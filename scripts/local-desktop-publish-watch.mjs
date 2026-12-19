// local-desktop-publish-watch.mjs — watcher 识别 router run 是否属于 desktop-build 的纯函数。
//
// 2026-12-18 hmd 0.3.39 事故(复盘 D10 / F8 / item 43):router run 创建后先注册
// 非构建 job(如 desktop-build / resolve params),构建腿 mac dmg+zip / win nsis
// 尚未注册;旧实现见 jobs.length>0 且 legs.length===0 即返回 null → 主循环把
// 成功 run 永久标 `skipped: non-desktop`,不再重看,发布运维只能手工补发。
//
// 判定口径:
//   - jobs 为空(尚未注册任何 job)→ pending,本轮不标任何状态;
//   - 有 job 但无构建腿:
//       * run 仍非终态(queued / in_progress / waiting / requested / pending)
//         → pending(构建腿可能稍后才注册),绝不标 skipped;
//       * run 已终态(completed)且确无构建腿 → non-desktop(可安全跳过);
//   - 有构建腿 → desktop,附带成功腿数(调用方等全绿)。
// 状态缺失且无 conclusion 时按非终态处理(保守:pending 只多查一轮,误标 skipped 会永久漏发)。

export const DESKTOP_BUILD_LEG_RE = /mac dmg\+zip|win nsis/;

function jobNamesOf(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .map((j) => (typeof j?.name === 'string' ? j.name : null))
    .filter(Boolean);
}

export function isTerminalRun(run) {
  if (!run || typeof run !== 'object') return false;
  if (run.status === 'completed') return true;
  // 显式给出非 completed 状态 → 未终态
  if (typeof run.status === 'string' && run.status) return false;
  // 无 status 字段时退回 conclusion:有 conclusion 即 GitHub 已判定结束
  return run.conclusion != null;
}

/**
 * @param {{jobs?: Array<{name?: string, conclusion?: string|null}>,
 *          run?: {status?: string|null, conclusion?: string|null}|null}} input
 * @returns {{status:'pending', reason:string, jobNames?:string[]}
 *          |{status:'non-desktop', runStatus:string|null, conclusion:string|null, jobNames:string[]}
 *          |{status:'desktop', legs:number, ok:number}}
 */
export function classifyRunJobs({ jobs, run } = {}) {
  const jobNames = jobNamesOf(jobs);
  if (jobNames.length === 0) {
    return { status: 'pending', reason: 'jobs-not-registered' };
  }
  const legs = jobs.filter((j) => DESKTOP_BUILD_LEG_RE.test(String(j?.name || '')));
  if (legs.length === 0) {
    if (!isTerminalRun(run)) {
      return { status: 'pending', reason: 'legs-not-registered', jobNames };
    }
    return {
      status: 'non-desktop',
      runStatus: run?.status ?? null,
      conclusion: run?.conclusion ?? null,
      jobNames,
    };
  }
  const ok = legs.filter((j) => j.conclusion === 'success').length;
  return { status: 'desktop', legs: legs.length, ok };
}
