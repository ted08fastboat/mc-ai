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
export function buildRunArgs(j, { name, env = {}, image, createOnly = false } = {}) {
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
    ...(createOnly ? ['create'] : ['run', '-d']),
    '--name', name || j.Name?.replace(/^\//, '') || '',
    '--restart', j.HostConfig?.RestartPolicy?.Name || 'unless-stopped'
  ];
  const hc = j.HostConfig || {};
  const used = new Set();
  for (const b of hc.Binds || []) {
    const parts = b.split(':');
    if (parts.length < 2) continue; // 匿名卷须从实际挂载恢复卷名
    args.push('-v', b);
    used.add(parts[1]);
  }
  const mounts = new Map((hc.Mounts || []).map(m => [m.Target, m]));
  for (const actual of j.Mounts || []) {
    const dest = actual.Destination;
    const old = mounts.get(dest);
    if (old?.Type === 'tmpfs') throw Error('暂不支持自动重建 tmpfs 挂载');
    mounts.set(dest, { ...old, Type: actual.Type, Target:dest, Source:actual.Type === 'volume' ? actual.Name : actual.Source,
      ReadOnly:actual.RW === false || old?.ReadOnly });
  }
  for (const [dest, m] of mounts) {
    if (used.has(dest)) continue;
    if (!['bind','volume'].includes(m.Type) || !dest || !m.Source || /[,"\r\n]/.test(dest + m.Source)
        || m.VolumeOptions?.Subpath || m.BindOptions?.NonRecursive) {
      throw Error('挂载配置无法无损复用，已取消重建');
    }
    const opts = ['type=' + m.Type, 'src=' + m.Source, 'dst=' + dest];
    if (m.ReadOnly) opts.push('readonly');
    if (m.BindOptions?.Propagation) opts.push('bind-propagation=' + m.BindOptions.Propagation);
    if (m.VolumeOptions?.NoCopy) opts.push('volume-nocopy');
    args.push('--mount', opts.join(','));
    used.add(dest);
  }
  if (!used.has('/data')) throw Error('无法确认 /data 数据卷，已取消重建');
  for (const [field, flag] of Object.entries({Memory:'--memory',MemoryReservation:'--memory-reservation',
    MemorySwap:'--memory-swap',CpuShares:'--cpu-shares',CpuPeriod:'--cpu-period',CpuQuota:'--cpu-quota',
    CpusetCpus:'--cpuset-cpus',PidsLimit:'--pids-limit'})) {
    if (hc[field]) args.push(flag, String(hc[field]));
  }
  if (hc.NanoCpus) args.push('--cpus',String(hc.NanoCpus / 1e9));
  if (hc.ReadonlyRootfs) args.push('--read-only');
  if (hc.Init) args.push('--init');
  if (j.Config?.User) args.push('--user', j.Config.User);
  for (const [k,v] of Object.entries(j.Config?.Labels || {})) args.push('--label', k + '=' + v);
  if (hc.LogConfig?.Type) args.push('--log-driver', hc.LogConfig.Type);
  for (const [k,v] of Object.entries(hc.LogConfig?.Config || {})) args.push('--log-opt', k + '=' + v);
  for (const [cport, binds] of Object.entries(j.HostConfig?.PortBindings || {})) {
    for (const b of binds || []) {
      const hostIp = b.HostIp?.includes(':') ? '[' + b.HostIp + ']' : b.HostIp;
      args.push('-p', (hostIp ? hostIp + ':' : '') + b.HostPort + ':' + cport);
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

export function verifyRebuild(old, next) {
  const source = obj => (obj?.Mounts || []).find(m => m.Destination === '/data');
  const a = source(old), b = source(next);
  if (!a || !b || a.Type !== b.Type || a.Source !== b.Source || a.Name !== b.Name || !a.Source || b.RW === false)
    throw Error('重建后 /data 来源或权限不符，禁止启动');
  if (Number(old.HostConfig?.Memory || 0) !== Number(next.HostConfig?.Memory || 0))
    throw Error('重建后容器内存限制不符，禁止启动');
}
