# Kiểm kê "legacy" trong cấu hình agent / provider / effort / model

Phạm vi: cấu hình agent, provider defaults, effort, model routing. Các chỗ khác có từ "legacy" (bubblewrap, Splunk, Telegram, Bitbucket SSH, prod-errors, metrics `claude_ms`, …) chỉ ghi một dòng **ngoài phạm vi** ở cuối.

Ngày khảo sát: 2026-11-29. Mọi `file:dòng` đã mở lại trên `main` tại thời điểm tạo tài liệu.

---

## 1. `legacyAgentConfiguration()` — GIỮ (đổi tên)

|                    |                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nó là gì**       | Hàm dựng `AgentConfiguration` phiên bản 1 từ env/`config` (model, effort env, timeout, profiles từ `config.agent.models`). Không đọc DB.                                                                                                                                                                                         |
| **Định nghĩa**     | `src/agent/configuration.ts` (~173)                                                                                                                                                                                                                                                                                              |
| **Ai gọi**         | `refreshEnvironmentDefaults` (`configuration.ts` ~522); `resolveStepAgent` khi `run.agent_configuration` rỗng (`stepAgent.ts` ~141) — gồm chat title với run `null`, `completeForRun({ agent_provider })` chưa có snapshot; lần import đầu của `loadAgentConfiguration` (`configurationStore.ts` ~76); nhiều test dựng snapshot. |
| **Sống / chết**    | **Sống.** Đây là tài liệu mặc định từ môi trường, không phải mã chết.                                                                                                                                                                                                                                                            |
| **Bằng chứng**     | Call sites trên; khi cờ derive tắt và không có snapshot, effort/model vẫn resolve qua document này.                                                                                                                                                                                                                              |
| **Rủi ro nếu xóa** | Chat title, classify-before-snapshot, refresh env defaults, và first-load settings đều gãy.                                                                                                                                                                                                                                      |
| **Khuyến nghị**    | **GIỮ**, đổi tên thành `environmentAgentConfiguration` (commit thuần đổi tên).                                                                                                                                                                                                                                                   |

---

## 2. `convertLegacyConfiguration` + `importLegacyAgentPatch` — GIỮ

|                    |                                                                                                                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nó là gì**       | Chuẩn hóa patch dạng Settings cũ (`model`, `models`, `maxTurns`, `defaultProvider`, `enabledProviders`, `codex`/`antigravity`/`copilot` với `reasoningEffort`) vào document agent.                                                                                                     |
| **Định nghĩa**     | `convertLegacyConfiguration` — `configuration.ts` (~362); `importLegacyAgentPatch` — `configurationStore.ts` (~33)                                                                                                                                                                     |
| **Ai gọi**         | `src/platform/operatorSettings.ts` (~493) mỗi khi lưu Settings có các khóa trên; `loadAgentConfiguration` lần đầu (`configurationStore.ts` ~76) khi chưa có dòng `agent_configuration`. UI: `web/src/pages/Settings.tsx` vẫn giữ shape `codex: { model, reasoningEffort }` (~39, ~80). |
| **Sống / chết**    | **Sống** qua giao diện Settings + import lần đầu.                                                                                                                                                                                                                                      |
| **Rủi ro nếu xóa** | Lưu Settings operator không còn cập nhật routing document; máy mới mất đường bootstrap từ `settings.operator`.                                                                                                                                                                         |
| **Khuyến nghị**    | **GIỮ** đến khi UI chuyển hẳn sang API cấu hình agent mới (việc riêng, ngoài phạm vi).                                                                                                                                                                                                 |

---

## 3. Nhãn `"legacy provider default"` trong `default_sources` — GIỮ chuỗi

|                 |                                                                                                                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nó là gì**    | Chuỗi metadata nguồn field: giá trị đến từ default dựng sẵn / chưa được operator ghi đè tường minh thành `"provider default"`.                                                                                                                                                                                    |
| **Ai dùng**     | Ghi trong `legacyAgentConfiguration` / `patchProviderConfiguration` (`configuration.ts` ~261, ~475–496); so khớp trong `refreshEnvironmentDefaults` (`configuration.ts` ~527, ~543); lưu trong dòng `settings` và snapshot run; assert trong test (`verification.test.ts` ~610–618, `effort-derivation.test.ts`). |
| **Sống / chết** | **Sống.** Đổi tên chuỗi cần migration dữ liệu đã lưu.                                                                                                                                                                                                                                                             |
| **Khuyến nghị** | **GIỮ** chuỗi; thêm comment giải thích đây là giá trị đã persist (không phải “mã legacy”).                                                                                                                                                                                                                        |

---

## 4. Run cũ không có `agent_configuration` (trước migration 061) — chờ DB

|                                                                                                                                                                                                                                                                                                                                                                                                  |                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nó là gì**                                                                                                                                                                                                                                                                                                                                                                                     | Nhánh xử lý run lịch sử với `agent_configuration IS NULL` / `=== null`.                                                                                                                                                                                                                                                                                           |
| **Ai gọi**                                                                                                                                                                                                                                                                                                                                                                                       | `complete.ts` (~45–46) throw recovery; `harness/stages/preflight.ts` (~31–43) hỏi recovery; `attempts.ts` `resolveEffectiveAgent` (~444–452) lấy `effective_agent` attempt trước; `stepAgent.ts` (~158) `substituteEnabledProvider` khi không có snapshot; `decisions.ts` (~134–142) `authorized-recovery`; `sharing/backfill.ts` (~166) skip khi thiếu snapshot. |
| **Sống / chết**                                                                                                                                                                                                                                                                                                                                                                                  | Chỉ chết nếu DB không còn run nào `agent_configuration IS NULL` — **không biết từ code**.                                                                                                                                                                                                                                                                         |
| **SQL chỉ đọc** (chạy trên DB thật):                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                                                                                                                                                                                                                                   |
|                                                                                                                                                                                                                                                                                                                                                                                                  | `SELECT count(*) AS runs_without_snapshot FROM workflow_runs WHERE agent_configuration IS NULL;`                                                                                                                                                                                                                                                                  |
|                                                                                                                                                                                                                                                                                                                                                                                                  | `SELECT key FROM settings WHERE key IN ('operator','agent_configuration');`                                                                                                                                                                                                                                                                                       |
| **Kế hoạch xóa nếu cả hai kết quả cho thấy không còn phụ thuộc** (`count = 0` và không còn cần import từ `operator`): gỡ/siết nhánh null ở `complete.ts`, `preflight.ts`, `attempts.ts` (`resolveEffectiveAgent`), `stepAgent.ts` (`substituteEnabledProvider` khi thiếu snapshot — cân nhắc kỹ), `decisions.ts` recovery, cập nhật test recovery/historical; **không viết code trong đợt này**. |
| **Khuyến nghị**                                                                                                                                                                                                                                                                                                                                                                                  | **Chờ xác nhận DB.**                                                                                                                                                                                                                                                                                                                                              |

---

## 5. Mục khác trong phạm vi

| Mục                                                                                  | Phân loại                 | Ghi chú                                                                                                                          |
| ------------------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Test `codex_model` / step legacy keys (`test/step-agent.integration.ts` ~158)        | **GIỮ**                   | Khóa hành vi sau khi gỡ `legacyStepValues` (commit `c4481ad`): key step cũ bị bỏ qua (`model` → null), chỉ `config.agent` thắng. |
| Biến cục bộ `legacy` trong `legacyAgentConfiguration` / `convertLegacyConfiguration` | **GIỮ** (đổi tên hàm cha) | Chỉ là tên biến nội bộ.                                                                                                          |
| Comment “legacy runs” trong `attempts.ts` (~436)                                     | **GIỮ**                   | Mô tả nhánh null snapshot.                                                                                                       |

---

## Ngoài phạm vi (một dòng mỗi mục)

- `config.system` bubblewrap `"off" = legacy trusted…` (`src/config.ts`)
- Copilot `hosts.json` legacy path / `copilot models` subcommand (`src/agent/providers/copilot/capabilities.ts`)
- Splunk relative search “legacy” (`src/integrations/splunk.ts`)
- Telegram dual-transport / legacy chat discovery (`src/telegram/store.ts`)
- Bitbucket `legacyBitbucketHttpsUrl` (`src/repos/remote.ts`)
- Prod-errors notify legacy path / SQL CTE (`src/prodErrors/scan.ts`)
- Metrics `claude_ms` legacy duration name (`src/api/metrics.ts`)
- Checkpoint compatibility `"legacy"` (`src/workflow/checkpointView.ts`)
- Scope guard `scope` null = legacy run (`src/agent/scopeGuard.ts`)
- Stream owner claiming legacy (`src/api/stream.ts`)
- Harness failure “legacy provider label” (`src/agent/harness/state.ts`)

---

## Kết luận

| Nhóm                                 | Mục                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Xóa được ngay bằng chứng từ code** | _(rỗng)_                                                                                                                                                                       |
| **Chờ xác nhận DB**                  | Nhánh run `agent_configuration` null (mục 4)                                                                                                                                   |
| **Giữ**                              | `legacyAgentConfiguration` (đổi tên), `convertLegacyConfiguration` / `importLegacyAgentPatch`, chuỗi `"legacy provider default"`, test khóa step key cũ, các mục ngoài phạm vi |
