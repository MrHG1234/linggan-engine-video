// 统一错误码。code 会跨进程（客户端 ↔ 服务端）传递，前端据此展示友好文案。
export const ERR = {
  NO_LOGIN: 'NO_LOGIN',                     // 平台未登录/登录失效
  NEED_VERIFY: 'NEED_VERIFY',               // 平台要求验证码/滑块，等待用户处理
  RISK_CONTROL: 'RISK_CONTROL',             // 风控（频繁/空结果），需要退避
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',       // 平台适配器空实现
  AGENT_OFFLINE: 'AGENT_OFFLINE',           // 客户端未连接
  PRIVACY_IMAGE: 'PRIVACY_IMAGE',           // Seedance：InputImageSensitiveContentDetected.PrivacyInformation
  PRIVACY_VIDEO: 'PRIVACY_VIDEO',           // Seedance：InputVideoSensitiveContentDetected.PrivacyInformation
  CONTENT_BLOCKED: 'CONTENT_BLOCKED',       // 其他内容安全拦截
  INSUFFICIENT_CREDITS: 'INSUFFICIENT_CREDITS',
  CREDIT_CAP: 'CREDIT_CAP',                 // 超过单条视频积分上限
  PROVIDER_CONFIG: 'PROVIDER_CONFIG',       // 缺少密钥/配置
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  PROVIDER_REJECT: 'PROVIDER_REJECT',       // 上游拒收这次请求（400 参数不合法等）：重试也不会好，必须改输入
  BAD_INPUT: 'BAD_INPUT',
  CANCELLED: 'CANCELLED',
  TIMEOUT: 'TIMEOUT',
};

export class AppError extends Error {
  constructor(code, message, { retryable = false, details } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}

// 明确不该重试的错误码：重试同样的输入只会得到同样的结果，还会白扣积分 / 让任务无限排队。
export const NOT_RETRYABLE = ['PROVIDER_REJECT', 'BAD_INPUT', 'PROVIDER_CONFIG', 'CONTENT_BLOCKED', 'PRIVACY_VIDEO', 'PRIVACY_IMAGE', 'INSUFFICIENT_CREDITS', 'CREDIT_CAP', 'CANCELLED'];

/** 只看错误码判断还能不能重试（没有错误码时按可重试处理，与原来的默认一致） */
export const isRetryableCode = (code) => (code ? !NOT_RETRYABLE.includes(code) : true);

export const isRetryable = (e) => {
  if (!e) return false;
  if (NOT_RETRYABLE.includes(e.code)) return false;
  return !!(e.retryable || ['TIMEOUT', 'PROVIDER_ERROR', 'RISK_CONTROL', 'AGENT_OFFLINE'].includes(e.code) || /ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|5\d\d/.test(String(e.message)));
};

export const ERROR_TEXT = {
  NO_LOGIN: '抖音登录已失效，请在客户端重新扫码登录',
  NEED_VERIFY: '抖音要求安全验证，请在客户端弹出的抖音窗口里完成验证',
  RISK_CONTROL: '平台风控限流，系统已自动放慢节奏重试',
  NOT_IMPLEMENTED: '该平台即将支持',
  AGENT_OFFLINE: '没有连接到你的电脑客户端，请打开「灵感引擎·短视频版」客户端并保持登录',
  PRIVACY_IMAGE: '这张人物照片需要先完成人像认证才能稳定使用，已自动改用照片特征生成',
  PRIVACY_VIDEO: '这一段画面暂时没能生成，系统已自动换一种处理方式重试',
  CONTENT_BLOCKED: '这段内容没有通过安全检查，请换一条对标或调整补充要求',
  INSUFFICIENT_CREDITS: '积分不足，请充值或联系管理员',
  CREDIT_CAP: '这条视频已用到单条积分上限，已暂停，避免超支',
  PROVIDER_CONFIG: '这条视频暂时做不了：系统里有一项服务还没准备好，不是你这边的问题，我们已经记下来会尽快处理；可以先换一条或稍后再来',
  PROVIDER_ERROR: '生成服务有点忙，系统会自动重试',
  PROVIDER_REJECT: '这次生成没能提交成功，系统已停下等我们处理，不用反复重试',
  BAD_INPUT: '参数有误',
  CANCELLED: '已取消',
  TIMEOUT: '处理超时，系统会自动重试',
};
