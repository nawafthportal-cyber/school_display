"""وضع الاختبارات على الشاشة: من جلسات اليوم إلى كتل محرك اليوم والقائمة الجانبية."""
from __future__ import annotations

from datetime import date, datetime, time as dt_time, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.test import RequestFactory, SimpleTestCase, TestCase
from django.utils import timezone

from core.models import School
from schedule import api_views as av
from schedule.exams import exam_day_for, exam_timeline
from schedule.models import (
    ClassLesson,
    DaySchedule,
    ExamSchedule,
    ExamSession,
    ExamStage,
    Period,
    SchoolClass,
    SchoolClosure,
    SchoolSettings,
    Subject,
    Teacher,
)
from schedule.time_engine import build_day_snapshot

RIYADH = ZoneInfo("Asia/Riyadh")


def _session(subject, start, end):
    return SimpleNamespace(subject=subject, starts_at=start, ends_at=end)


class ExamTimelineTests(SimpleTestCase):
    day = date(2026, 12, 20)

    def test_overlapping_sessions_merge_into_one_window(self):
        blocks = exam_timeline(
            [
                _session("الرياضيات", dt_time(7, 30), dt_time(9, 0)),
                _session("الفيزياء", dt_time(7, 30), dt_time(9, 30)),
                _session("العلوم", dt_time(8, 0), dt_time(8, 45)),
            ],
            self.day,
            RIYADH,
        )
        self.assertEqual(len(blocks), 1)
        block = blocks[0]
        self.assertTrue(block["exam"])
        self.assertEqual(block["kind"], "period")
        self.assertEqual(block["label"], "اختبارات اليوم")
        self.assertEqual(block["start"], datetime(2026, 12, 20, 7, 30, tzinfo=RIYADH))
        # نافذة الدمج تمتد إلى نهاية أطول اختبار فيها.
        self.assertEqual(block["end"], datetime(2026, 12, 20, 9, 30, tzinfo=RIYADH))

    def test_one_subject_names_the_window_and_separate_windows_are_numbered(self):
        blocks = exam_timeline(
            [
                _session("القرآن الكريم", dt_time(7, 30), dt_time(8, 30)),
                _session("القرآن الكريم", dt_time(7, 30), dt_time(8, 15)),
                _session("الرياضيات", dt_time(9, 0), dt_time(10, 0)),
                _session("العلوم", dt_time(9, 30), dt_time(10, 30)),
            ],
            self.day,
            RIYADH,
        )
        self.assertEqual([b["label"] for b in blocks], ["اختبار القرآن الكريم", "اختبارات الفترة الثانية"])
        self.assertEqual([b["index"] for b in blocks], [1, 2])

    def test_sessions_with_broken_times_are_skipped(self):
        blocks = exam_timeline(
            [_session("الرياضيات", dt_time(9, 0), dt_time(8, 0)), _session("العلوم", None, dt_time(8, 0))],
            self.day,
            RIYADH,
        )
        self.assertEqual(blocks, [])


class ExamScheduleModelTests(TestCase):
    def setUp(self):
        self.school = School.objects.create(name="مدرسة النموذج", slug="exam-model-school")

    def test_end_before_start_and_long_ranges_are_rejected(self):
        backwards = ExamSchedule(school=self.school, title="فترة", start_date=date(2026, 12, 20), end_date=date(2026, 12, 19))
        with self.assertRaises(ValidationError):
            backwards.full_clean()
        too_long = ExamSchedule(school=self.school, title="فترة", start_date=date(2026, 1, 1), end_date=date(2026, 6, 1))
        with self.assertRaises(ValidationError):
            too_long.full_clean()

    def test_a_day_without_sessions_inside_the_period_is_a_normal_day(self):
        schedule = ExamSchedule.objects.create(
            school=self.school, title="فترة", start_date=date(2026, 12, 20), end_date=date(2026, 12, 24),
        )
        stage = ExamStage.objects.create(schedule=schedule, name="الأول المتوسط", order=1)
        ExamSession.objects.create(
            schedule=schedule, stage=stage, date=date(2026, 12, 21), subject="العلوم",
            starts_at=dt_time(8, 0), ends_at=dt_time(9, 0),
        )
        self.assertIsNone(exam_day_for(self.school.pk, date(2026, 12, 20)))
        self.assertIsNotNone(exam_day_for(self.school.pk, date(2026, 12, 21)))
        schedule.is_active = False
        schedule.save()
        self.assertIsNone(exam_day_for(self.school.pk, date(2026, 12, 21)))


class ExamDaySnapshotTests(TestCase):
    """يوم الاختبار يستبدل الحصص في العدّاد ومسار اليوم والقائمة الجانبية."""

    def setUp(self):
        cache.clear()
        self.factory = RequestFactory()
        self.school = School.objects.create(name="مدرسة الاختبارات", slug="exam-day-school")
        self.settings = SchoolSettings.objects.create(
            school=self.school, name=self.school.name, timezone_name="Asia/Riyadh",
        )
        self.today = date(2026, 12, 20)  # الأحد
        weekday = self.today.weekday() + 1
        day = DaySchedule.objects.create(settings=self.settings, weekday=weekday, is_active=True, periods_count=2)
        Period.objects.create(day=day, index=1, starts_at=dt_time(7, 0), ends_at=dt_time(7, 45))
        Period.objects.create(day=day, index=2, starts_at=dt_time(7, 50), ends_at=dt_time(8, 35))
        ClassLesson.objects.create(
            settings=self.settings,
            school_class=SchoolClass.objects.create(settings=self.settings, name="الأول أ"),
            weekday=weekday,
            period_index=1,
            subject=Subject.objects.create(school=self.school, name="رياضيات"),
            teacher=Teacher.objects.create(school=self.school, name="معلم تجريبي"),
        )
        self.schedule = ExamSchedule.objects.create(
            school=self.school, title="اختبارات نهاية الفصل", start_date=self.today, end_date=self.today + timedelta(days=4),
        )
        first = ExamStage.objects.create(schedule=self.schedule, name="الأول المتوسط", order=1)
        second = ExamStage.objects.create(schedule=self.schedule, name="الثاني المتوسط", order=2)
        ExamSession.objects.create(
            schedule=self.schedule, stage=first, date=self.today, subject="الرياضيات",
            starts_at=dt_time(8, 0), ends_at=dt_time(9, 30), location="لجان 1–4",
        )
        ExamSession.objects.create(
            schedule=self.schedule, stage=second, date=self.today, subject="العلوم",
            starts_at=dt_time(8, 0), ends_at=dt_time(9, 0),
        )

    def tearDown(self):
        cache.clear()

    def _snap(self, hour, minute, day=None):
        now = datetime.combine(day or self.today, dt_time(hour, minute), tzinfo=RIYADH)
        return build_day_snapshot(self.settings, now=now)

    def test_exam_window_replaces_the_periods(self):
        snap = self._snap(8, 30)

        self.assertEqual(snap["state"]["type"], "period")
        self.assertTrue(snap["state"]["exam"])
        self.assertEqual(snap["current_period"]["label"], "اختبارات اليوم")
        self.assertEqual([b.get("exam") for b in snap["day_path"]], [True])
        self.assertEqual(snap["exams"]["title"], "اختبارات نهاية الفصل")
        self.assertEqual(snap["exams"]["date"], "2026-12-20")
        self.assertEqual(
            [(s["stage"], s["subject"], s["from"], s["to"]) for s in snap["exams"]["sessions"]],
            [("الأول المتوسط", "الرياضيات", "08:00", "09:30"), ("الثاني المتوسط", "العلوم", "08:00", "09:00")],
        )
        self.assertEqual(snap["exams"]["sessions"][0]["location"], "لجان 1–4")

    def test_the_active_window_follows_the_exam_not_the_first_period(self):
        # الحصة الأولى 7:00 لكنها لا تُعرض اليوم: الشاشة تصحو قبل الاختبار بنصف ساعة.
        early = self._snap(7, 10)
        self.assertEqual(early["state"]["reason"], "before_hours")
        self.assertEqual(early["meta"]["active_window"]["start"], "2026-12-20T07:30:00+03:00")
        self.assertEqual(early["meta"]["active_window"]["end"], "2026-12-20T09:45:00+03:00")

        waiting = self._snap(7, 45)
        self.assertNotEqual(waiting["state"]["type"], "period")
        self.assertEqual(waiting["next_period"]["label"], "اختبارات اليوم")
        self.assertEqual(len(waiting["day_path"]), 1)

    def test_the_final_snapshot_hides_lesson_assignments_on_exam_days(self):
        day_snap = self._snap(8, 30)
        final = av._build_final_snapshot(
            self.factory.get("/api/display/snapshot/"), self.settings, day_snap=day_snap, merge_real_data=True,
        )
        self.assertEqual(final["period_classes"], [])
        self.assertEqual(final["period_classes_map"], {})
        self.assertIn("exams", final)

    def test_keeping_the_timetable_shows_exams_beside_the_periods(self):
        self.schedule.replaces_timetable = False
        self.schedule.save()
        snap = self._snap(7, 10)

        self.assertEqual(snap["state"]["type"], "period")
        self.assertFalse(snap["state"].get("exam", False))
        self.assertEqual(len(snap["day_path"]), 2)
        self.assertFalse(snap["exams"]["replaces_timetable"])

    def test_a_closure_wins_over_the_exam_day(self):
        SchoolClosure.objects.create(
            settings=self.settings, title="إجازة طارئة", start_date=self.today, end_date=self.today,
        )
        snap = self._snap(8, 30)
        self.assertEqual(snap["state"]["reason"], "holiday")
        self.assertNotIn("exams", snap)

    def test_the_window_label_follows_the_remaining_subjects(self):
        self.assertEqual(self._snap(8, 30)["current_period"]["label"], "اختبارات اليوم")
        ExamSession.objects.filter(subject="العلوم").delete()
        # بعد الحذف يبقى اختبار مادة واحدة فيُسمّى بها.
        self.assertEqual(self._snap(8, 30)["current_period"]["label"], "اختبار الرياضيات")
