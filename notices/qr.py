"""رمز QR لرابط التنبيه بصيغة مضغوطة تبنيها الشاشة رسمًا.

ترسل اللقطة مصفوفة الوحدات صفوفًا من 0 و1 بدل صورة: حجمها بضع مئات من
البايتات، وتعمل من النسخة المحفوظة بلا اتصال، ولا تحتاج الشاشة مكتبة QR.
"""
from __future__ import annotations

from functools import lru_cache

import qrcode


@lru_cache(maxsize=256)
def qr_rows(url: str) -> tuple[str, ...]:
    code = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, border=0)
    code.add_data(url)
    code.make(fit=True)
    return tuple("".join("1" if cell else "0" for cell in row) for row in code.get_matrix())
