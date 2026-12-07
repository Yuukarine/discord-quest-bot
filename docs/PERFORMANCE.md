# Đo hiệu năng trước khi tối ưu

## Đã áp dụng ở đâu?

`workers-profiling` là skill phát triển, không phải chức năng runtime và không được đưa vào prompt AI. Đã đọc [hướng dẫn profiling production chính thức](https://developers.cloudflare.com/workers/observability/profiling-in-production/). Chưa có xác nhận account, Worker, môi trường và deployed version nên **chưa thu production profile**, chưa cài hoặc đăng nhập `cf` và chưa thay đổi tài nguyên remote.

Thêm một smoke profiler **offline Node/V8**, không giả nhận là Cloudflare production profiling:

```bash
cd /home/yuukari_ne/My-Project/bot-agent-main
npm run build
npm run profile:local -- --outdir /tmp/bot-worker-profile-YOUR_UNIQUE_RUN --iterations 1000
```

`npm run build` là Wrangler dry-run local. Script profiling không đọc `.dev.vars`, không dùng credential từ environment, không gọi Discord/AI/D1/Queue và chặn mọi `fetch`. Output bắt buộc là thư mục tuyệt đối bên ngoài source tree. File đã tồn tại bị từ chối, không bị ghi đè. Thư mục profile nên riêng tư: profile chứa đường dẫn mã trên máy mặc dù không ghi prompt/key thật.

## Đầu ra

- `worker-local.cpuprofile`: CPU sampling V8 ở interval 1.000 microsecond; mở bằng DevTools Performance/JavaScript Profiler hoặc công cụ đọc `.cpuprofile`.
- `metrics.json`: Node version, bundle SHA-256, số lần chạy, wall time (ms), process CPU user/system (ms), process memory before/after/delta (bytes), p50/p95/max latency (ms), throughput fixture (lượt/giây), top sampled frames và `network_attempts`.
- Mỗi fixture warmup 20 lần, đo 100–10.000 lần theo tham số. Request tạo mới, body response được đọc hết. Thời gian tạo fixture request cũng nằm trong phép đo.

Bốn fixture chạy default `fetch` của bundle thật:

| Fixture | Trạng thái bắt buộc | Phạm vi |
|---|---:|---|
| `/health` | 200 | Xử lý health response |
| Gateway thiếu chữ ký | 401 | Fail closed trước parse/role/database |
| Gateway chữ ký hết hạn | 401 | Kiểm tra timestamp |
| Gateway HMAC hợp lệ, JSON cố tình lỗi | 400 | Xác minh crypto thực, dừng trước database/queue |

Script dùng secret **fixture cố định**, không lấy key triển khai. Signatures được chuẩn bị ngoài vòng đo. Kiểm tra trạng thái sai hoặc có bất kỳ network attempt nào làm capture thất bại, không ghi profile thành công.

## Diễn giải đúng bằng chứng

Lần smoke đầu đã chạy 1.000 lần/fixture, cả bốn trạng thái đúng, `network_attempts=0`; profile và metrics tạo trong `/tmp/bot-local-profile-20261205-initial`. Đó là bundle trước khi hoàn tất module quản trị mới, **không phải số đo production hoặc benchmark release cuối**. Khi source thay đổi phải build lại và dùng thư mục capture mới; kiểm bundle SHA trong metrics trước khi so sánh.

Các fixture trên **không đo** độ trễ provider, toàn bộ guard → answer → guard, gửi Discord, D1, Queue hoặc giới hạn hệ thống thật. Process CPU có thể lớn hơn wall do nhiều luồng. Delta memory chịu ảnh hưởng GC/JIT và không chứng minh allocation rate hoặc memory leak. CPU samples bao gồm harness, Node internals, crypto waiting và inspector overhead. Top frames chỉ gắn generated `dist/index.js`, chưa tự symbolicate source maps. Capture ngắn dễ nhiễu; tăng iterations và lặp ít nhất 3 lần khi so sánh cùng Node/máy/workload.

Không có bằng chứng để thêm caching prompt, rút ngắn output hoặc tiết kiệm token. Chưa sửa code theo một hotspot suy đoán.

## Capture local sau tích hợp

Đã build lại bundle và chạy 1.000 lượt/fixture (4.000 lượt đo, cộng warmup), **network_attempts=0**. Profile và metrics đã được mở/parse lại, SHA-256 bundle khớp file đã build:

- Metrics: `/home/yuukari_ne/.codex/artifacts/bot-restart-20261204-234347/local-profile-release/metrics.json`.
- CPU: `/home/yuukari_ne/.codex/artifacts/bot-restart-20261204-234347/local-profile-release/worker-local.cpuprofile`.
- Bundle SHA-256: `fe07fa57185c7a1351d856689a1a4d930a17032c50cef63dea0eadea3cb73dda`.
- Node `v26.10.0`; total wall 133.106 ms, process user/system CPU 191.906/23.308 ms.

| Fixture | Số lượt / status | p95 (ms) |
|---|---|---:|
| `health` | 1000 / 200 | 0.0266 |
| `gateway_missing_signature` | 1000 / 401 | 0.0262 |
| `gateway_stale_signature` | 1000 / 401 | 0.0123 |
| `gateway_verified_invalid_json` | 1000 / 400 | 0.2170 |

Đây là smoke offline ngắn, không phải SLA hoặc bằng chứng bot production nhanh hơn. Samples phần lớn gồm harness/Node/crypto; chưa có hotspot runtime đủ tin cậy để sửa theo suy đoán. Không thêm cơ chế tiết kiệm token.

## Khi được phép đo Cloudflare thật

1. Chủ bot xác nhận account, Worker, environment và version cần đo. Không suy ra từ nhãn resource trong `wrangler.toml`.
2. Chọn symptom và workload cụ thể: CPU, latency hay allocation pressure. Chuẩn bị traffic thử riêng, không log nội dung chat.
3. Kiểm source maps và phiên bản công cụ theo guide hiện hành. Production CPU/Heap capture cần traffic vào isolate đang hoạt động; không đo lại request lịch sử.
4. Thu CPU hoặc heap **pprof** trong cửa sổ được xác nhận (guide hỗ trợ 1.000–50.000 ms). Heap profile là sampling allocations, không phải retained heap snapshot.
5. Gắn hotspot có bằng chứng với function/source, sửa nhỏ nhất, chạy lại cùng workload. Lưu duration/units/build SHA. Không hứa “bot nhanh hơn” dựa trên smoke local.
