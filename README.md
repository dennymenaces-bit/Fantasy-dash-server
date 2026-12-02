# Fantasy Dash Racing 3D — Server Online Match

Server (Node.js + `ws`) untuk mode **ONLINE MATCH**: akun username/password, login tamu,
lobby room, quick match, dan relay real-time posisi kart / item / hasil finis.

## Jalankan
```
npm install
npm start            # port 8080 (atau env PORT)
```
Di game: ONLINE MATCH → **⚙ Pengaturan Server** → isi `ws://localhost:8080` (lokal) atau
`wss://nama-server-kamu.onrender.com` (publik) → SIMPAN.
Buka game di 2 tab/perangkat untuk mencoba bertanding.

## Akun
- **Daftar**: username 3–12 karakter (huruf/angka/_), password min. 6 karakter.
- Password disimpan sebagai hash **scrypt + salt** (tidak pernah disimpan polos).
- Login sukses memberi token sesi 30 hari → game masuk otomatis saat dibuka lagi. **Keluar akun** menghapus token.
- Pembatasan: 5 percobaan login salah → terkunci 60 detik; maks 5 pendaftaran/jam per IP.
- **Tamu**: tanpa password, nama sementara, tidak punya token. Matikan dengan env `ALLOW_GUEST=0`.
- Data akun disimpan di `accounts.json` (env `DATA_FILE` untuk mengubah lokasi).
  ⚠ Di hosting gratis dengan disk sementara (mis. Render free) file ini bisa hilang saat server restart —
  pakai disk persisten (volume) atau pindahkan ke database jika akun harus awet.

## Deploy
Render / Railway / Fly.io / VPS: upload folder ini, start command `npm start`.
Pakai **wss://** (HTTPS) bila game dibuka dari alamat HTTPS.

## Catatan
- Tiap pemain menghitung kartnya sendiri (client-authoritative); server hanya relay → cocok untuk teman/komunitas, belum tahan cheat.
- Jalankan di belakang HTTPS/WSS agar password tidak terkirim polos di jaringan.
