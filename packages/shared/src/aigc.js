// AIGC 隐式标识（《人工智能生成合成内容标识办法》+ GB 45438-2025 元数据字段）
import { createHash } from 'node:crypto';

export function buildAigcMeta({ producer, produceId, propagator = '', propagateId = '', digestSource = '' }) {
  return {
    Label: '1',                      // 1 = AI 生成合成内容
    ContentProducer: String(producer || ''),
    ProduceID: String(produceId || ''),
    ReservedCode1: digestSource ? createHash('sha256').update(digestSource).digest('hex').slice(0, 32) : '',
    ContentPropagator: String(propagator),
    PropagateID: String(propagateId),
    ReservedCode2: '',
  };
}

/** 转成 ffmpeg -metadata 参数 */
export function aigcFfmpegArgs(meta) {
  const json = JSON.stringify(meta);
  return ['-metadata', `AIGC=${json}`, '-metadata', `comment=AIGC ${json}`, '-metadata', 'description=本内容由人工智能生成合成', '-movflags', '+use_metadata_tags'];
}
