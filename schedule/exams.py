"""أيام الاختبار على شاشة العرض.

يحوّل جلسات الاختبار في يوم واحد إلى أمرين:

* ``exam_timeline``: كتل زمنية بصيغة كتل الحصص نفسها، فيعمل عليها محرك اليوم
  في الشاشة (العدّاد، الجرس، مسار اليوم) دون مسار خاص.
* ``exam_payload``: جدول اليوم لكل مرحلة، تعرضه الشاشة مكان «حصص جارية».

الجلسات المتداخلة تُدمج في نافذة واحدة: محرك اليوم يفترض كتلًا متتابعة لا
تتقاطع، ومرحلة تنتهي قبل غيرها تبقى ظاهرة بوقتها في الجدول.
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Any, Optional

from django.utils import timezone

_ORDINALS = ("الأولى", "الثانية", "الثالثة", "الرابعة", "الخامسة", "السادسة", "السابعة", "الثامنة")


def exam_day_for(school_id: int | None, day: date) -> Optional[dict[str, Any]]:
    """فترة الاختبارات الفعّالة وجلساتها في ``day``، أو ``None``.

    يعيد ``None`` أيضًا إن لم يكن في اليوم اختبار، حتى داخل الفترة: يوم بلا
    جلسات يبقى يوم دراسة عاديًا.
    """
    if not school_id:
        return None
    from schedule.models import ExamSchedule, ExamSession

    schedule = (
        ExamSchedule.objects.filter(
            school_id=school_id,
            is_active=True,
            start_date__lte=day,
            end_date__gte=day,
        )
        .order_by("-start_date", "-id")
        .first()
    )
    if schedule is None:
        return None
    sessions = list(
        ExamSession.objects.filter(schedule=schedule, date=day)
        .select_related("stage")
        .order_by("starts_at", "stage__order", "stage__id")
    )
    if not sessions:
        return None
    return {"schedule": schedule, "sessions": sessions}


def _windows(sessions) -> list[dict[str, Any]]:
    windows: list[dict[str, Any]] = []
    valid = [s for s in sessions if s.starts_at and s.ends_at and s.ends_at > s.starts_at]
    for session in sorted(valid, key=lambda s: (s.starts_at, s.ends_at)):
        if windows and session.starts_at < windows[-1]["end"]:
            current = windows[-1]
            current["end"] = max(current["end"], session.ends_at)
            current["subjects"].add(session.subject.strip())
        else:
            windows.append({
                "start": session.starts_at,
                "end": session.ends_at,
                "subjects": {session.subject.strip()},
            })
    return windows


def _window_label(window: dict[str, Any], number: int, total: int) -> str:
    subjects = {s for s in window["subjects"] if s}
    if len(subjects) == 1:
        return "اختبار " + next(iter(subjects))
    if total == 1:
        return "اختبارات اليوم"
    ordinal = _ORDINALS[number - 1] if number <= len(_ORDINALS) else str(number)
    return "اختبارات الفترة " + ordinal


def exam_timeline(sessions, day: date, tz) -> list[dict[str, Any]]:
    """كتل اليوم من جلسات الاختبار، بصيغة ``_build_timeline_for_days``."""
    windows = _windows(sessions)
    timeline = []
    for number, window in enumerate(windows, start=1):
        timeline.append({
            "kind": "period",
            "exam": True,
            "index": number,
            "label": _window_label(window, number, len(windows)),
            "class": None,
            "teacher": None,
            "start": timezone.make_aware(datetime.combine(day, window["start"]), tz),
            "end": timezone.make_aware(datetime.combine(day, window["end"]), tz),
        })
    return timeline


def exam_payload(exam_day: dict[str, Any], day: date) -> dict[str, Any]:
    schedule = exam_day["schedule"]
    return {
        "id": schedule.pk,
        "title": schedule.title,
        "date": day.isoformat(),
        "replaces_timetable": bool(schedule.replaces_timetable),
        "quiet_notice": schedule.quiet_notice or "",
        "sessions": [
            {
                "stage": session.stage.name,
                "stage_order": session.stage.order,
                "subject": session.subject,
                "from": session.starts_at.strftime("%H:%M"),
                "to": session.ends_at.strftime("%H:%M"),
                "location": session.location or "",
            }
            for session in exam_day["sessions"]
        ],
    }
