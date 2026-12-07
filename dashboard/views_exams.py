"""جدول الاختبارات: فترة بتواريخها، مراحلها (حتى 15)، وجلسات كل يوم.

سير العمل للمدير:
1. ينشئ الفترة ويكتب مراحلها (أو يختار قالبًا جاهزًا للمرحلة الدراسية).
2. يفتح كل يوم اختبار ويكتب لكل مرحلة مادتها ووقتها في جدول واحد.

الإدخال يومًا بيوم لأن هذا شكل جدول الاختبارات الورقي الذي يصل المدرسة:
صف لكل يوم، وعمود لكل مرحلة.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta

from django import forms
from django.contrib import messages
from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Count, Q
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.http import require_POST

from schedule.models import ExamSchedule, ExamSession, ExamStage

from .access import get_active_school_or_redirect
from .decorators import manager_required
from .view_helpers import _invalidate_display_cache

AR_WEEKDAYS = ("الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت", "الأحد")
AR_MONTHS = ("يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر")


def day_label(day: date) -> str:
    """«الأحد 20 ديسمبر»: words read in RTL text without the bidi flips of 2026-12-20."""
    return f"{AR_WEEKDAYS[day.weekday()]} {day.day} {AR_MONTHS[day.month - 1]}"

STAGE_PRESETS = {
    "primary": ("الأول الابتدائي", "الثاني الابتدائي", "الثالث الابتدائي", "الرابع الابتدائي", "الخامس الابتدائي", "السادس الابتدائي"),
    "intermediate": ("الأول المتوسط", "الثاني المتوسط", "الثالث المتوسط"),
    "secondary": ("الأول الثانوي", "الثاني الثانوي", "الثالث الثانوي"),
}


class ExamScheduleForm(forms.ModelForm):
    class Meta:
        model = ExamSchedule
        fields = ["title", "start_date", "end_date", "replaces_timetable", "quiet_notice", "is_active"]
        widgets = {
            "title": forms.TextInput(attrs={"maxlength": 120, "placeholder": "اختبارات نهاية الفصل الدراسي الأول"}),
            "start_date": forms.DateInput(format="%Y-%m-%d", attrs={"type": "date"}),
            "end_date": forms.DateInput(format="%Y-%m-%d", attrs={"type": "date"}),
            "quiet_notice": forms.TextInput(attrs={"maxlength": 80}),
        }

    def __init__(self, *args, school=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.school = school
        if school is not None:
            self.instance.school = school

    def clean(self):
        cleaned = super().clean()
        start, end = cleaned.get("start_date"), cleaned.get("end_date")
        if start and end and end >= start and self.school is not None and cleaned.get("is_active", True):
            overlap = ExamSchedule.objects.filter(
                school=self.school, is_active=True, start_date__lte=end, end_date__gte=start,
            ).exclude(pk=self.instance.pk or 0).first()
            if overlap is not None:
                raise ValidationError(f"تتداخل هذه التواريخ مع «{overlap.title}». عدّل التواريخ أو أوقف الفترة الأخرى.")
        return cleaned


def _posted_stages(request) -> tuple[list[tuple[int | None, str]], list[str]]:
    """صفوف المراحل من النموذج: (المعرّف إن وُجد، الاسم)، مع أخطاء التحقق."""
    ids = request.POST.getlist("stage_id")
    names = request.POST.getlist("stage_name")
    rows: list[tuple[int | None, str]] = []
    errors: list[str] = []
    seen: set[str] = set()
    for index, raw_name in enumerate(names):
        name = " ".join((raw_name or "").split())[:60]
        raw_id = ids[index] if index < len(ids) else ""
        stage_id = int(raw_id) if raw_id.isdigit() else None
        if name:
            if name in seen:
                errors.append(f"المرحلة «{name}» مكررة.")
            seen.add(name)
        rows.append((stage_id, name))
    named = [row for row in rows if row[1]]
    if not named:
        errors.append("أضف مرحلة واحدة على الأقل.")
    if len(named) > ExamSchedule.MAX_STAGES:
        errors.append(f"الحد الأقصى {ExamSchedule.MAX_STAGES} مرحلة.")
    return rows, errors


def _save_stages(schedule: ExamSchedule, rows: list[tuple[int | None, str]]) -> None:
    existing = {stage.pk: stage for stage in schedule.stages.all()}
    kept: set[int] = set()
    order = 0
    # Free the names first so a swap of two names cannot hit the unique constraint.
    for stage in existing.values():
        stage.name = f"__tmp_{stage.pk}"
        stage.save(update_fields=["name"])
    for stage_id, name in rows:
        if not name:
            continue
        order += 1
        stage = existing.get(stage_id) if stage_id else None
        if stage is None:
            stage = ExamStage(schedule=schedule)
        stage.name = name
        stage.order = order
        stage.save()
        kept.add(stage.pk)
    for stage_id, stage in existing.items():
        if stage_id not in kept:
            stage.delete()


def _schedule_status(schedule: ExamSchedule, today: date) -> str:
    if not schedule.is_active:
        return "paused"
    if schedule.end_date < today:
        return "past"
    if schedule.start_date > today:
        return "upcoming"
    return "current"


@manager_required
def exam_list(request):
    school, response = get_active_school_or_redirect(request)
    if response:
        return response

    if request.method == "POST":
        form = ExamScheduleForm(request.POST, school=school)
        stage_rows, stage_errors = _posted_stages(request)
        if form.is_valid() and not stage_errors:
            with transaction.atomic():
                schedule = form.save()
                _save_stages(schedule, stage_rows)
            _invalidate_display_cache(school)
            messages.success(request, f"أُنشئت «{schedule.title}». أدخل الآن اختبارات كل يوم.")
            return redirect("dashboard:exam_detail", pk=schedule.pk)
        for error in stage_errors:
            messages.error(request, error)
        if not form.is_valid():
            messages.error(request, "تعذّر حفظ فترة الاختبارات. راجع الحقول المظللة.")
        stage_items = [{"id": "", "name": name} for _, name in stage_rows]
    else:
        form = ExamScheduleForm(school=school)
        stage_items = []

    today = timezone.localdate()
    schedules = list(
        ExamSchedule.objects.filter(school=school).annotate(
            stage_count=Count("stages", distinct=True),
            session_count=Count("sessions", distinct=True),
            exam_days=Count("sessions__date", distinct=True),
        )
    )
    for schedule in schedules:
        schedule.status = _schedule_status(schedule, today)
    return render(
        request,
        "dashboard/exam_list.html",
        {
            "form": form,
            "schedules": schedules,
            "stage_items": stage_items,
            "max_stages": ExamSchedule.MAX_STAGES,
            "stage_presets": STAGE_PRESETS,
        },
    )


@manager_required
def exam_detail(request, pk: int):
    school, response = get_active_school_or_redirect(request)
    if response:
        return response
    schedule = get_object_or_404(ExamSchedule, pk=pk, school=school)

    if request.method == "POST":
        form = ExamScheduleForm(request.POST, instance=schedule, school=school)
        stage_rows, stage_errors = _posted_stages(request)
        if form.is_valid() and not stage_errors:
            with transaction.atomic():
                schedule = form.save()
                _save_stages(schedule, stage_rows)
                # Sessions outside the new date range can no longer be shown.
                schedule.sessions.filter(Q(date__lt=schedule.start_date) | Q(date__gt=schedule.end_date)).delete()
            _invalidate_display_cache(school)
            messages.success(request, "حُفظت إعدادات فترة الاختبارات.")
            return redirect("dashboard:exam_detail", pk=schedule.pk)
        for error in stage_errors:
            messages.error(request, error)
        if not form.is_valid():
            messages.error(request, "تعذّر الحفظ. راجع الحقول المظللة.")
        stage_items = [{"id": stage_id or "", "name": name} for stage_id, name in stage_rows]
    else:
        form = ExamScheduleForm(instance=schedule, school=school)
        stage_items = [{"id": stage.pk, "name": stage.name} for stage in schedule.stages.all()]

    today = timezone.localdate()
    sessions_by_day: dict[date, list[ExamSession]] = {}
    for session in schedule.sessions.select_related("stage").order_by("date", "starts_at", "stage__order"):
        sessions_by_day.setdefault(session.date, []).append(session)
    days = []
    day = schedule.start_date
    while day <= schedule.end_date:
        sessions = sessions_by_day.get(day, [])
        subjects = []
        for session in sessions:
            if session.subject not in subjects:
                subjects.append(session.subject)
        days.append({
            "date": day,
            "weekday": AR_WEEKDAYS[day.weekday()],
            "sessions": sessions,
            "subjects": subjects,
            "start": min((s.starts_at for s in sessions), default=None),
            "end": max((s.ends_at for s in sessions), default=None),
            "is_today": day == today,
            "is_past": day < today,
        })
        day += timedelta(days=1)

    return render(
        request,
        "dashboard/exam_detail.html",
        {
            "schedule": schedule,
            "form": form,
            "stage_items": stage_items,
            "days": days,
            "exam_day_count": len(sessions_by_day),
            "status": _schedule_status(schedule, today),
            "max_stages": ExamSchedule.MAX_STAGES,
            "stage_presets": STAGE_PRESETS,
        },
    )


def _parse_hhmm(raw: str):
    try:
        return datetime.strptime((raw or "").strip(), "%H:%M").time()
    except ValueError:
        return None


@manager_required
def exam_day_edit(request, pk: int, day: str):
    school, response = get_active_school_or_redirect(request)
    if response:
        return response
    schedule = get_object_or_404(ExamSchedule, pk=pk, school=school)
    try:
        exam_date = date.fromisoformat(day)
    except ValueError:
        messages.error(request, "تاريخ غير صالح.")
        return redirect("dashboard:exam_detail", pk=schedule.pk)
    if not (schedule.start_date <= exam_date <= schedule.end_date):
        messages.error(request, "هذا اليوم خارج فترة الاختبارات.")
        return redirect("dashboard:exam_detail", pk=schedule.pk)

    stages = list(schedule.stages.all())
    existing = {
        session.stage_id: session
        for session in ExamSession.objects.filter(schedule=schedule, date=exam_date).order_by("starts_at")
    }
    errors: dict[int, str] = {}
    rows = []
    if request.method == "POST":
        default_from = (request.POST.get("default_from") or "").strip()
        default_to = (request.POST.get("default_to") or "").strip()
        to_create = []
        for stage in stages:
            subject = " ".join((request.POST.get(f"subject_{stage.pk}") or "").split())[:80]
            raw_from = (request.POST.get(f"from_{stage.pk}") or "").strip()
            raw_to = (request.POST.get(f"to_{stage.pk}") or "").strip()
            location = " ".join((request.POST.get(f"location_{stage.pk}") or "").split())[:80]
            if subject:
                # A stage with a subject but no time of its own takes the defaults.
                raw_from, raw_to = raw_from or default_from, raw_to or default_to
            rows.append({"stage": stage, "subject": subject, "from": raw_from, "to": raw_to, "location": location})
            if not subject:
                continue
            starts_at, ends_at = _parse_hhmm(raw_from), _parse_hhmm(raw_to)
            if not starts_at or not ends_at:
                errors[stage.pk] = "حدّد وقت البداية والنهاية."
            elif ends_at <= starts_at:
                errors[stage.pk] = "وقت النهاية قبل البداية."
            else:
                to_create.append(ExamSession(
                    schedule=schedule, stage=stage, date=exam_date, subject=subject,
                    starts_at=starts_at, ends_at=ends_at, location=location,
                ))
        if not errors:
            with transaction.atomic():
                ExamSession.objects.filter(schedule=schedule, date=exam_date).delete()
                ExamSession.objects.bulk_create(to_create)
            _invalidate_display_cache(school)
            if to_create:
                messages.success(request, f"حُفظت اختبارات {day_label(exam_date)} — عدد المراحل: {len(to_create)}.")
            else:
                messages.success(request, f"أصبح {day_label(exam_date)} بلا اختبارات، ويعود فيه الجدول الدراسي.")
            if request.POST.get("next") == "following":
                following = exam_date + timedelta(days=1)
                if following <= schedule.end_date:
                    return redirect("dashboard:exam_day_edit", pk=schedule.pk, day=following.isoformat())
            return redirect("dashboard:exam_detail", pk=schedule.pk)
        messages.error(request, "بعض الصفوف تحتاج تصحيحًا.")
    else:
        default_from = existing and min(s.starts_at for s in existing.values()).strftime("%H:%M") or ""
        default_to = existing and max(s.ends_at for s in existing.values()).strftime("%H:%M") or ""
        for stage in stages:
            session = existing.get(stage.pk)
            rows.append({
                "stage": stage,
                "subject": session.subject if session else "",
                "from": session.starts_at.strftime("%H:%M") if session else "",
                "to": session.ends_at.strftime("%H:%M") if session else "",
                "location": session.location if session else "",
            })
    for row in rows:
        row["error"] = errors.get(row["stage"].pk, "")

    previous_day = exam_date - timedelta(days=1)
    next_day = exam_date + timedelta(days=1)
    return render(
        request,
        "dashboard/exam_day.html",
        {
            "schedule": schedule,
            "exam_date": exam_date,
            "weekday": AR_WEEKDAYS[exam_date.weekday()],
            "day_label": day_label(exam_date),
            "rows": rows,
            "default_from": default_from or "07:30",
            "default_to": default_to or "09:30",
            "previous_day": previous_day if previous_day >= schedule.start_date else None,
            "next_day": next_day if next_day <= schedule.end_date else None,
            "subject_suggestions": sorted(set(
                ExamSession.objects.filter(schedule__school=school).values_list("subject", flat=True)[:200]
            )),
        },
    )


@manager_required
@require_POST
def exam_delete(request, pk: int):
    school, response = get_active_school_or_redirect(request)
    if response:
        return response
    schedule = get_object_or_404(ExamSchedule, pk=pk, school=school)
    title = schedule.title
    schedule.delete()
    _invalidate_display_cache(school)
    messages.success(request, f"حُذفت «{title}» بجميع مراحلها واختباراتها.")
    return redirect("dashboard:exam_list")
