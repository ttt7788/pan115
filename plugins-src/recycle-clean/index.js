'use strict';
/**
 * 115 回收站清空插件（工具类插件）。
 * - 复用本站已登录的 115 账号（ctx.pan115，多端任意在线端），不用再填 Cookie。
 * - 查看回收站：数量/总大小，指定文件夹时同时报匹配数量。
 * - 清空回收站：留空指定文件夹 = 全部清空；填文件夹名/cid = 只彻底删除匹配条目。
 *   需要 115 安全密钥（6 位数字），在插件设置里填（脱敏保存）。
 * - 定时清空：设置里开启并填每天执行时间，主程序统一调度（ctx.scheduleDaily），
 *   指定文件夹与安全密钥复用同一配置；结果写日志，失败当天只试一次。
 * 接口：GET webapi.115.com/rb（aid=7）列表；POST /rb/secret_del（tid + password）彻底删除，
 * 不传 tid 即清空全部。参考 p115client recyclebin_list / recyclebin_clean。
 */

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + ' ' + units[i];
}

/** 指定文件夹匹配：条目本身是该文件夹（名或 cid 一致），或原父目录是该文件夹（cid/名一致） */
function matchFolder(item, folder) {
  const f = String(folder || '').trim();
  if (!f) return true;
  if (item.id === f) return true;                       // cid 直接命中条目本身
  if (item.parentId && item.parentId === f) return true; // 原父目录 cid 命中
  if (item.isDir && item.name === f) return true;        // 文件夹名命中（整夹删除，内容随之彻底删除）
  if (item.parentName && item.parentName === f) return true;
  return false;
}

function summarize(list) {
  return {
    count: list.length,
    size: list.reduce((sum, x) => sum + (Number(x.size) || 0), 0),
    dirs: list.filter(x => x.isDir).length
  };
}

function activate(ctx) {
  const folderOf = () => String(ctx.config.get('folder') || '').trim();
  const passwordOf = () => String(ctx.config.get('password') || '').trim();

  async function loadMatched() {
    const folder = folderOf();
    const { count, list, truncated } = await ctx.pan115.recycleListAll();
    const matched = folder ? list.filter(x => matchFolder(x, folder)) : list;
    return { folder, count, list, matched, truncated };
  }

  ctx.registerAction({
    id: 'view', label: '查看回收站',
    description: '统计回收站条目数量与总大小（指定文件夹时同时报匹配数量）'
  }, async () => {
    const { folder, count, list, matched, truncated } = await loadMatched();
    const all = summarize(list);
    const lines = [
      '回收站共 ' + count + ' 条（已读取 ' + all.count + ' 条，其中文件夹 ' + all.dirs + ' 个），总大小 ' + formatSize(all.size) + '。'
    ];
    if (truncated) lines.push('条目过多，只读取了前 ' + list.length + ' 条统计。');
    if (folder) {
      const m = summarize(matched);
      lines.push('指定文件夹「' + folder + '」匹配 ' + m.count + ' 条，总大小 ' + formatSize(m.size) + '。');
      if (matched.length) {
        lines.push('匹配条目（前 20 条）：');
        for (const x of matched.slice(0, 20)) {
          lines.push('- ' + (x.isDir ? '[文件夹] ' : '') + x.name + '（' + formatSize(x.size) + '）');
        }
        if (matched.length > 20) lines.push('… 其余 ' + (matched.length - 20) + ' 条未列出');
      }
    } else if (list.length) {
      lines.push('最近删除（前 20 条）：');
      for (const x of list.slice(0, 20)) {
        lines.push('- ' + (x.isDir ? '[文件夹] ' : '') + x.name + '（' + formatSize(x.size) + '）');
      }
    }
    ctx.log.info('查看回收站：共 ' + count + ' 条，' + formatSize(all.size)
      + (folder ? '；指定文件夹「' + folder + '」匹配 ' + matched.length + ' 条' : ''));
    return { message: lines.join('\n'), count, matched: matched.length, size: all.size };
  });

  /** 清空回收站（手动动作与定时任务共用）：prefix 进日志区分来源 */
  async function clearRecycle(prefix) {
    const folder = folderOf();
    const password = passwordOf();
    const { count, list, matched } = await loadMatched();
    if (!count || !list.length) {
      ctx.log.info(prefix + '回收站已经是空的');
      return { message: '回收站已经是空的，不用清理。', deleted: 0, size: 0 };
    }
    if (folder && !matched.length) {
      ctx.log.info(prefix + '指定文件夹「' + folder + '」在回收站中没有匹配条目，未删除任何内容');
      return { message: '指定文件夹「' + folder + '」在回收站中没有匹配条目，未删除任何内容。回收站共 ' + count + ' 条。', deleted: 0, size: 0 };
    }
    const target = folder ? matched : list;
    const sum = summarize(target);
    // 指定文件夹：按 tid 逐批彻底删除匹配条目；留空：不传 tid 一次清空全部
    const r = await ctx.pan115.recycleClean(folder ? target.map(x => x.id) : [], password);
    const scope = folder ? '指定文件夹「' + folder + '」的 ' + sum.count + ' 条' : '全部 ' + count + ' 条';
    const deleted = folder ? sum.count : count;
    ctx.log.info(prefix + '完成：彻底删除' + scope + '，释放 ' + formatSize(sum.size));
    return {
      message: '已彻底删除' + scope + '，释放 ' + formatSize(sum.size) + '。删除后不可恢复。',
      deleted,
      size: sum.size,
      cleared: r.cleared
    };
  }

  ctx.registerAction({
    id: 'clear', label: '清空回收站', danger: true,
    description: '彻底删除回收站条目（指定文件夹时只删匹配条目），不可恢复',
    confirm: '确定要彻底清空回收站吗？删除后不可恢复。\n\n如果设置了指定文件夹，只清该文件夹相关条目；留空则清空全部回收站。'
  }, async () => clearRecycle('清空回收站：'));

  // 定时清空：主程序统一调度，每天到设定时间执行；开关/时间每次检查读最新配置，
  // 指定文件夹与安全密钥复用上面的配置。失败（含密码错误）由调度器保证当天只试一次。
  ctx.scheduleDaily({
    id: 'daily-clear',
    label: '定时清空回收站',
    enabled: () => {
      const v = ctx.config.get('scheduleEnabled');
      return v === true || v === 'true' || v === 1;
    },
    time: () => String(ctx.config.get('scheduleTime') || '04:30').trim() || '04:30'
  }, async () => {
    ctx.log.info('定时清空回收站：开始（指定文件夹「' + (folderOf() || '全部') + '」）');
    try {
      const r = await clearRecycle('定时清空回收站：');
      ctx.log.info('定时清空回收站：结束，删除 ' + (r.deleted || 0) + ' 条，释放 ' + formatSize(r.size || 0));
      return r;
    } catch (e) {
      ctx.log.error('定时清空回收站：失败（当天不再重试）：' + e.message);
      throw e;
    }
  });
}

module.exports = { activate, _test: { formatSize, matchFolder, summarize } };
