"""إدخال جدول الاختبارات من لوحة المدرسة، وصورة التنبيه ورمز QR."""
from __future__ import annotations

from datetime import date, time, timedelta
from io import BytesIO
from tempfile import TemporaryDirectory

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import RequestFactory, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from PIL import Image

from core.models import School, SubscriptionPlan, UserProfile
from notices.models import Announcement
from schedule.api_views import _merge_real_data_into_snapshot
from schedule.models import ExamSchedule, ExamSession, ExamStage, SchoolSettings
from subscriptions.models import SchoolSubscription


class _ManagerMixin:
    def _manager(self, slug: str):
        cache.clear()
        self.school = School.objects.create(name="مدرسة تجريبية", slug=slug)
        self.settings = SchoolSettings.objects.create(name=self.school.name, school=self.school)
        self.manager = get_user_model().objects.create_user(username=f"{slug}_manager", password="StrongPass123!")
        profile = UserProfile.objects.create(user=self.manager, active_school=self.school)
        profile.schools.add(self.school)
        plan = SubscriptionPlan.objects.create(
            code=f"{slug}-plan", name="باقة تجريبية", price=100, duration_days=30, max_screens=5,
        )
        SchoolSubscription.objects.create(
            school=self.school, plan=plan, starts_at=timezone.localdate(),
            ends_at=timezone.localdate() + timedelta(days=30), status="active",
        )
        self.client.force_login(self.manager)


class ExamScheduleDashboardTests(_ManagerMixin, TestCase):
    def setUp(self):
        self._manager("exam-dashboard")
        self.start = date(2026, 12, 20)

    def _create(self, stages, **overrides):
        data = {
            "title": "اختبارات نهاية الفصل",
            "start_date": self.start.isoformat(),
            "end_date": (self.start + timedelta(days=4)).isoformat(),
            "quiet_notice": "يرجى الهدوء — اختبارات",
            "replaces_timetable": "on",
            "is_active": "on",
            "stage_id": [""] * len(stages),
            "stage_name": stages,
        }
        data.update(overrides)
        return self.client.post(reverse("dashboard:exam_list"), data)

    def test_up_to_fifteen_stages_are_saved_in_order(self):
        names = [f"المرحلة {n}" for n in range(1, 16)]
        response = self._create(names)

        schedule = ExamSchedule.objects.get()
        self.assertRedirects(response, reverse("dashboard:exam_detail", args=[schedule.pk]), fetch_redirect_response=False)
        self.assertEqual(list(schedule.stages.values_list("name", flat=True)), names)
        self.assertEqual(list(schedule.stages.values_list("order", flat=True)), list(range(1, 16)))

    def test_a_sixteenth_stage_is_refused(self):
        response = self._create([f"المرحلة {n}" for n in range(1, 17)])
        self.assertEqual(response.status_code, 200)
        self.assertFalse(ExamSchedule.objects.exists())
        self.assertContains(response, "الحد الأقصى 15 مرحلة")

    def test_duplicate_and_missing_stages_are_refused(self):
        self.assertContains(self._create(["الأول المتوسط", "الأول المتوسط"]), "مكررة")
        self.assertContains(self._create(["", "  "]), "أضف مرحلة واحدة على الأقل")
        self.assertFalse(ExamSchedule.objects.exists())

    def test_overlapping_active_periods_are_refused(self):
        self._create(["الأول المتوسط"])
        response = self._create(["الثاني المتوسط"], title="فترة متداخلة",
                                start_date=(self.start + timedelta(days=2)).isoformat())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(ExamSchedule.objects.count(), 1)
        self.assertContains(response, "تتداخل هذه التواريخ")

    def _schedule_with_stages(self, *names):
        schedule = ExamSchedule.objects.create(
            school=self.school, title="فترة", start_date=self.start, end_date=self.start + timedelta(days=2),
        )
        stages = [ExamStage.objects.create(schedule=schedule, name=n, order=i) for i, n in enumerate(names, 1)]
        return schedule, stages

    def test_day_entry_saves_only_stages_with_a_subject_and_fills_default_times(self):
        schedule, (first, second, third) = self._schedule_with_stages("الأول", "الثاني", "الثالث")
        url = reverse("dashboard:exam_day_edit", args=[schedule.pk, "2026-12-20"])
        response = self.client.post(url, {
            "default_from": "07:30", "default_to": "09:30",
            f"subject_{first.pk}": "الرياضيات", f"location_{first.pk}": "لجان 1–3",
            f"subject_{second.pk}": "العلوم", f"from_{second.pk}": "10:00", f"to_{second.pk}": "11:00",
            f"subject_{third.pk}": "",
        })
        self.assertRedirects(response, reverse("dashboard:exam_detail", args=[schedule.pk]), fetch_redirect_response=False)
        sessions = {s.stage_id: s for s in ExamSession.objects.filter(schedule=schedule)}
        self.assertEqual(set(sessions), {first.pk, second.pk})
        self.assertEqual((sessions[first.pk].starts_at, sessions[first.pk].ends_at), (time(7, 30), time(9, 30)))
        self.assertEqual(sessions[first.pk].location, "لجان 1–3")
        self.assertEqual((sessions[second.pk].starts_at, sessions[second.pk].ends_at), (time(10, 0), time(11, 0)))

        # الحفظ الثاني يستبدل جلسات اليوم: مسح المادة يُلغي اختبار المرحلة.
        self.client.post(url, {"default_from": "07:30", "default_to": "09:30", f"subject_{second.pk}": "العلوم"})
        self.assertEqual(list(ExamSession.objects.values_list("stage_id", flat=True)), [second.pk])

    def test_a_bad_row_blocks_the_save_and_keeps_empty_rows_empty(self):
        schedule, (first, second) = self._schedule_with_stages("الأول", "الثاني")
        response = self.client.post(reverse("dashboard:exam_day_edit", args=[schedule.pk, "2026-12-20"]), {
            "default_from": "07:30", "default_to": "09:30",
            f"subject_{first.pk}": "الرياضيات", f"from_{first.pk}": "10:00", f"to_{first.pk}": "09:00",
        })
        self.assertEqual(response.status_code, 200)
        self.assertFalse(ExamSession.objects.exists())
        rows = {row["stage"].pk: row for row in response.context["rows"]}
        self.assertEqual(rows[first.pk]["error"], "وقت النهاية قبل البداية.")
        self.assertEqual((rows[second.pk]["from"], rows[second.pk]["to"]), ("", ""))

    def test_save_and_next_moves_to_the_following_day(self):
        schedule, (first,) = self._schedule_with_stages("الأول")
        response = self.client.post(reverse("dashboard:exam_day_edit", args=[schedule.pk, "2026-12-20"]), {
            "default_from": "07:30", "default_to": "09:30", f"subject_{first.pk}": "الرياضيات", "next": "following",
        })
        self.assertRedirects(
            response, reverse("dashboard:exam_day_edit", args=[schedule.pk, "2026-12-21"]), fetch_redirect_response=False,
        )

    def test_days_outside_the_period_are_not_editable(self):
        schedule, _ = self._schedule_with_stages("الأول")
        response = self.client.get(reverse("dashboard:exam_day_edit", args=[schedule.pk, "2026-12-30"]))
        self.assertRedirects(response, reverse("dashboard:exam_detail", args=[schedule.pk]), fetch_redirect_response=False)

    def test_shrinking_the_period_drops_sessions_outside_it(self):
        schedule, (first,) = self._schedule_with_stages("الأول")
        for offset in (0, 2):
            ExamSession.objects.create(
                schedule=schedule, stage=first, date=self.start + timedelta(days=offset), subject="الرياضيات",
                starts_at=time(8, 0), ends_at=time(9, 0),
            )
        self.client.post(reverse("dashboard:exam_detail", args=[schedule.pk]), {
            "title": "فترة", "start_date": self.start.isoformat(), "end_date": (self.start + timedelta(days=1)).isoformat(),
            "quiet_notice": "", "replaces_timetable": "on", "is_active": "on",
            "stage_id": [str(first.pk)], "stage_name": ["الأول — معدّل"],
        })
        first.refresh_from_db()
        self.assertEqual(first.name, "الأول — معدّل")
        self.assertEqual(list(ExamSession.objects.values_list("date", flat=True)), [self.start])

    def test_another_schools_period_is_not_reachable(self):
        other = School.objects.create(name="مدرسة أخرى", slug="exam-other-school")
        foreign = ExamSchedule.objects.create(
            school=other, title="فترة أخرى", start_date=self.start, end_date=self.start,
        )
        self.assertEqual(self.client.get(reverse("dashboard:exam_detail", args=[foreign.pk])).status_code, 404)
        self.assertEqual(
            self.client.get(reverse("dashboard:exam_day_edit", args=[foreign.pk, "2026-12-20"])).status_code, 404,
        )
        self.client.post(reverse("dashboard:exam_delete", args=[foreign.pk]))
        self.assertTrue(ExamSchedule.objects.filter(pk=foreign.pk).exists())


def _png_bytes(size=(1600, 900)) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", size, (22, 78, 99)).save(buffer, format="PNG")
    return buffer.getvalue()


class AnnouncementMediaTests(_ManagerMixin, TestCase):
    def setUp(self):
        self._manager("ann-media")
        self.media_dir = TemporaryDirectory()
        self.addCleanup(self.media_dir.cleanup)
        override = override_settings(MEDIA_ROOT=self.media_dir.name)
        override.enable()
        self.addCleanup(override.disable)

    def _post(self, **extra):
        starts_at = timezone.now().replace(second=0, microsecond=0) - timedelta(minutes=5)
        data = {
            "title": "معرض العلوم",
            "body": "سجّل مشروعك قبل نهاية الأسبوع.",
            "level": "info",
            "starts_at": starts_at.strftime("%Y-%m-%dT%H:%M"),
            "expires_at": (starts_at + timedelta(days=2)).strftime("%Y-%m-%dT%H:%M"),
            "is_active": "on",
        }
        data.update(extra)
        return self.client.post(reverse("dashboard:ann_create"), data)

    def test_image_and_link_reach_the_display_snapshot(self):
        response = self._post(
            image=SimpleUploadedFile("fair.png", _png_bytes(), content_type="image/png"),
            link_url="https://example.org/science-fair",
            link_label="امسح للتسجيل",
        )
        self.assertRedirects(response, reverse("dashboard:ann_list"), fetch_redirect_response=False)
        announcement = Announcement.objects.get()
        self.assertTrue(announcement.image.name.startswith("announcements/"))
        with Image.open(announcement.image.path) as stored:
            # الصورة تُصغَّر قبل الحفظ؛ الشاشة لا تحتاج أكثر من 1280 بكسل.
            self.assertLessEqual(max(stored.size), 1280)

        snap = {}
        _merge_real_data_into_snapshot(RequestFactory().get("/api/display/snapshot/"), snap, self.settings)
        item = snap["announcements"][0]
        self.assertIn("/media/announcements/", item["image_url"])
        self.assertEqual(item["link_url"], "https://example.org/science-fair")
        self.assertEqual(item["link_label"], "امسح للتسجيل")
        rows = item["qr_rows"]
        self.assertGreaterEqual(len(rows), 21)
        self.assertTrue(all(len(row) == len(rows) and set(row) <= {"0", "1"} for row in rows))

    def test_only_web_links_are_accepted(self):
        response = self._post(link_url="javascript:alert(1)", link_label="امسح")
        self.assertEqual(response.status_code, 200)
        self.assertFalse(Announcement.objects.exists())
        # خطأ واحد يشرح المشكلة، لا خطأ ثانٍ يطلب إضافة رابط موجود.
        self.assertEqual(len(response.context["form"].errors["link_url"]), 1)

    def test_a_label_needs_a_link(self):
        response = self._post(link_label="امسح للتسجيل")
        self.assertEqual(response.status_code, 200)
        self.assertIn("أضف الرابط", response.context["form"].errors["link_url"][0])

    def test_an_announcement_without_media_has_no_qr(self):
        self._post()
        snap = {}
        _merge_real_data_into_snapshot(RequestFactory().get("/api/display/snapshot/"), snap, self.settings)
        item = snap["announcements"][0]
        self.assertFalse(item.get("image_url"))
        self.assertNotIn("qr_rows", item)

    def test_the_current_image_can_be_removed(self):
        self._post(image=SimpleUploadedFile("fair.png", _png_bytes((400, 300)), content_type="image/png"))
        announcement = Announcement.objects.get()
        starts_at = timezone.localtime(announcement.starts_at)
        self.client.post(reverse("dashboard:ann_edit", args=[announcement.pk]), {
            "title": announcement.title, "body": announcement.body, "level": "info",
            "starts_at": starts_at.strftime("%Y-%m-%dT%H:%M"),
            "expires_at": timezone.localtime(announcement.expires_at).strftime("%Y-%m-%dT%H:%M"),
            "is_active": "on", "remove_image": "on",
        })
        announcement.refresh_from_db()
        self.assertFalse(announcement.image)
