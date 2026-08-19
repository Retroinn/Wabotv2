---
name: Panel API JSON sözleşmesi
description: Vanilla panel ile Express API arasındaki hata toleranslı cevap biçimi
---

Panel API’leri başarılı cevaplarda `{ success: true, data: ... }`, hatalarda `{ success: false, error: "..." }` döndürmeli. İstemci JSON parse etmeden önce HTTP durumu, Content-Type ve boş gövdeyi kontrol etmeli.

**Why:** Replit proxy veya servis hatalarında boş/HTML cevaplar doğrudan `response.json()` çağrısını bozup paneli durum kontrolünde kilitleyebiliyor.

**How to apply:** Yeni panel endpoint’lerini aynı JSON zarfıyla ekle; frontend’de tek ortak güvenli istek fonksiyonu kullan ve polling hatasında kullanıcıya anlaşılır durum göster.