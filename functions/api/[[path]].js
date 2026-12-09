/* InkBoard 云同步：挂在 Pages 站点上的入口
 * 地址形如 https://<项目>.pages.dev/api/list
 * 逻辑与 Worker 版共用 worker/core.js，只是多了 /api 前缀要剥掉。
 */
import { handle } from '../../worker/core.js';

export const onRequest = (context) => handle(context.request, context.env, '/api');
