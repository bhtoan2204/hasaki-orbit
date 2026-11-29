/** UI copy, namespace "usage.*". Keys must exist in both locales. */
const copy: Record<string, [string, string]> = {
  "usage.title": ["Mức sử dụng", "Usage"],
  "usage.subtitle": [
    "Mức sử dụng agent của bạn và hạn mức subscription Claude của bạn",
    "Your agent usage and your Claude subscription limits",
  ],
  "usage.subtitleAll": [
    "Mức sử dụng agent của mọi người dùng (chế độ hỗ trợ của admin)",
    "Agent usage of every user (administrator support view)",
  ],
  "usage.range": ["Khoảng thời gian", "Time range"],
  "usage.days": ["{n} ngày", "{n} d"],
  "usage.limits": ["Hạn mức subscription Claude của bạn", "Your Claude subscription limits"],
  "usage.limitsHint": [
    "Số liệu do Claude báo về trong lần chạy gần nhất bằng token của bạn; không cập nhật khi bạn dùng Claude ở nơi khác.",
    "As reported by Claude during the latest session on your token; not refreshed by Claude use elsewhere.",
  ],
  "usage.limit.five_hour": ["Phiên 5 giờ", "5-hour session"],
  "usage.limit.seven_day": ["Tuần (mọi model)", "Weekly (all models)"],
  "usage.limit.seven_day_opus": ["Tuần (Opus)", "Weekly (Opus)"],
  "usage.limit.seven_day_sonnet": ["Tuần (Sonnet)", "Weekly (Sonnet)"],
  "usage.limit.seven_day_overage_included": [
    "Tuần (gồm dùng thêm)",
    "Weekly (extra usage included)",
  ],
  "usage.limit.overage": ["Dùng thêm", "Extra usage"],
  "usage.limit.unknown": ["Hạn mức", "Limit"],
  "usage.status.allowed": ["Còn hạn mức", "Within limit"],
  "usage.status.allowed_warning": ["Sắp hết", "Near limit"],
  "usage.status.rejected": ["Đã hết", "Limit reached"],
  "usage.status.reset": ["Đã reset", "Window reset"],
  "usage.limitUnknown": ["Chưa có số liệu", "No reading"],
  "usage.limitReset": ["Cửa sổ đã reset sau lần đo này", "The window has reset since this reading"],
  "usage.limitNoReset": ["Chưa rõ thời điểm reset", "Reset time not reported"],
  "usage.resetsAt": ["Reset lúc {when}", "Resets {when}"],
  "usage.observedAt": ["đo lúc {when}", "read {when}"],
  "usage.notConnected": ["Bạn chưa kết nối Claude Code", "Claude Code is not connected"],
  "usage.notConnectedHint": [
    "Claude chưa chạy được cho tài khoản này cho đến khi bạn kết nối token của mình.",
    "Claude cannot run for this account until you connect your own token.",
  ],
  "usage.notConnectedShared": [
    "Việc của bạn đang chạy bằng đăng nhập chung của máy chủ, nên không có hạn mức riêng để hiển thị.",
    "Your work runs on the server's shared login, so there are no limits of your own to show.",
  ],
  "usage.connect": ["Kết nối trong Integrations", "Connect in Integrations"],
  "usage.noLimits": ["Chưa có số liệu hạn mức", "No limit reading yet"],
  "usage.noLimitsHint": [
    "Số liệu xuất hiện sau lần chạy Claude đầu tiên bằng token của bạn.",
    "A reading appears after the first Claude session on your token.",
  ],
  "usage.estimateHint": [
    "Token và chi phí là số provider báo về cho workflow và chat. Chi phí là ước tính quy đổi, không phải hoá đơn: subscription không tính tiền theo token.",
    "Tokens and cost are what providers reported for workflows and chat. Cost is an equivalent estimate, not a bill: a subscription is not charged per token.",
  ],
  "usage.tokensPerDay": ["Token mỗi ngày (input + output)", "Tokens per day (input + output)"],
  "usage.bySource": ["Token theo nguồn (input + output)", "Tokens by source (input + output)"],
  "usage.source.workflow": ["Workflow", "Workflow"],
  "usage.source.chat": ["Chat", "Chat"],
  "usage.byModel": ["Theo provider và model", "By provider and model"],
  "usage.byUser": ["Theo người dùng", "By user"],
  "usage.byUserHint": [
    "Chỉ admin ở chế độ hỗ trợ mới thấy bảng này.",
    "Only administrators in the support view see this table.",
  ],
};

export const usageMessages: Record<"vi" | "en", Record<string, string>> = {
  vi: Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, v[0]])),
  en: Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, v[1]])),
};
