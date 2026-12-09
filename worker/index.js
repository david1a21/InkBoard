/* InkBoard 云同步：Worker 入口（逻辑在 core.js）
 * 注意：*.workers.dev 在中国大陆常被 DNS 污染，日常请用 Pages 那条地址，
 * 见 functions/api/[[path]].js。
 */
import { handle } from './core.js';

export default {
  fetch(request, env) {
    return handle(request, env, '');
  }
};
