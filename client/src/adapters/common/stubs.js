// 其他平台：空实现，但同样接入公共层（节流、风控、会话），接口与抖音一致。
import { BaseAdapter } from './base.js';
import { AppError, ERR } from '@lj/shared';

function stub(platform, name, home) {
  return class extends BaseAdapter {
    constructor(o) { super({ ...o, platform }); this.platformName = name; this.home = home; }
    async login() { return this.guarded('action', '登录', async () => { throw new AppError(ERR.NOT_IMPLEMENTED, `${name}即将支持`); }); }
    async search() { return this.guarded('search', '搜索', async () => { throw new AppError(ERR.NOT_IMPLEMENTED, `${name}即将支持`); }); }
    async status() { return { loggedIn: false, supported: false, risk: this.risk.status() }; }
  };
}
export const KuaishouAdapter = stub('kuaishou', '快手', 'https://www.kuaishou.com');
export const ChannelsAdapter = stub('channels', '视频号', 'https://channels.weixin.qq.com');
export const BilibiliAdapter = stub('bilibili', 'B站', 'https://www.bilibili.com');
export const XiaohongshuVideoAdapter = stub('xiaohongshu', '小红书视频', 'https://www.xiaohongshu.com');
