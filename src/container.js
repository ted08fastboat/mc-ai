/**
 * 按现有容器配置拼一条 `docker run` 参数，并允许覆盖若干环境变量。
 *
 * docker 不能修改已建容器的环境变量（TYPE / VERSION …），所以「切换服务端类型」
 * 和「更新服务端版本」都要走：停服 → 旧容器改名备份 → 同样配置重建一个同名容器。
 */

/** 镜像自带、重建时不应该重复传的环境变量 */
const SKIP_ENV = /^(PATH|JAVA_HOME|JAVA_VERSION|LANG|LANGUAGE|LC_ALL|HOME|HOSTNAME|TERM)=/;

/**
 * @param {object} j docker inspect 返回的容器对象
 * @param {object} opts
 * @param {string} opts.name 新容器名
 * @param {Record<string,string>} [opts.env] 要覆盖的环境变量（值会被转成字符串）
 * @param {string} [opts.image] 覆盖镜像（默认沿用原容器镜像）
 */
export function buildRunArgs(j, { name, env = {}, image } = {}) {
  const envMap = new Map();
  for (const e of j.Config?.Env || []) {
    if (SKIP_ENV.test(e)) continue;
    const idx = e.indexOf('=');
    if (idx <= 0) continue;
    envMap.set(e.slice(0, idx), e);
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === null) continue;
    envMap.set(k, `${k}=${v}`);
  }

  const args = [
    'run', '-d',
    '--name', name || j.Name?.replace(/^\//, '') || '',
    '--restart', j.HostConfig?.RestartPolicy?.Name || 'unless-stopped'
  ];
  for (const b of j.HostConfig?.Binds || []) args.push('-v', b);
  for (const [cport, binds] of Object.entries(j.HostConfig?.PortBindings || {})) {
    for (const b of binds || []) {
      args.push('-p', `${b.HostIp ? `${b.HostIp}:` : ''}${b.HostPort}:${cport}`);
    }
  }
  const net = j.HostConfig?.NetworkMode;
  if (net && net !== 'bridge' && net !== 'default') args.push('--network', net);
  for (const e of envMap.values()) args.push('-e', e);
  args.push(image || j.Config.Image);
  return args;
}

/** 读取容器内 /data 挂载对应的宿主机目录（没有则返回空串） */
export function dataHostOf(j) {
  const m = (j?.Mounts || []).find((x) => x.Destination === '/data');
  return m?.Source || '';
}

/** 读取容器环境变量为对象 */
export function envOf(j) {
  const out = {};
  for (const e of j?.Config?.Env || []) {
    const idx = e.indexOf('=');
    if (idx > 0) out[e.slice(0, idx)] = e.slice(idx + 1);
  }
  return out;
}
