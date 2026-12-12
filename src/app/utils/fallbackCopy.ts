export function formatExportFallbackReason(
  reason: string | undefined,
  locale: 'zh' | 'en',
): string {
  const raw = (reason ?? '').trim();
  if (!raw) {
    return locale === 'en' ? 'Unknown graphics warning' : '未记录具体原因';
  }

  const translateFragment = (frag: string): string => {
    const f = frag.trim();
    if (!f) return '';
    if (f === 'ZRJD_FORCE_CPU_RENDER' || f === 'cpu-fallback-requested') {
      return locale === 'en' ? 'Compatibility mode forced' : '已指定使用处理器兼容模式';
    }
    if (f === 'ZRJD_SIMULATE_GPU_FAILURE') {
      return locale === 'en' ? 'Simulated graphics failure check' : '模拟显卡异常测试触发';
    }
    if (f === 'webglcontextlost') {
      return locale === 'en' ? 'Graphics device disconnected mid-render' : '导出过程中显卡连接中断';
    }
    if (f.startsWith('webgl2-init-failed:')) {
      const detail = f.slice('webgl2-init-failed:'.length).trim();
      return locale === 'en'
        ? `Graphics initialization failed (${detail})`
        : `显卡画面通道初始化失败（${detail}）`;
    }
    if (f.startsWith('webgl2-render-failed:')) {
      const detail = f.slice('webgl2-render-failed:'.length).trim();
      return locale === 'en'
        ? `Graphics rendering error (${detail})`
        : `显卡渲染画面时持续出错（${detail}）`;
    }
    if (f.startsWith('reinit-failed:')) {
      const detail = f.slice('reinit-failed:'.length).trim();
      return locale === 'en'
        ? `Graphics reconnect failed (${detail})`
        : `尝试重新连接显卡未成功（${detail}）`;
    }
    return f;
  };

  if (raw.startsWith('cpu-assist:')) {
    const body = raw.slice('cpu-assist:'.length).trim();
    const parts = body.split(';').map((s) => s.trim()).filter(Boolean);
    const framePart = parts[0] ?? '';
    const frameMatch = /(\d+)\s+frames?/i.exec(framePart);
    const frameCount = frameMatch ? Number(frameMatch[1]) : null;
    const details = parts
      .slice(frameMatch ? 1 : 0)
      .map(translateFragment)
      .filter(Boolean)
      .join('；');
    if (frameCount !== null) {
      return locale === 'en'
        ? details
          ? `${frameCount} frames assisted by processor (${details})`
          : `${frameCount} frames assisted by processor`
        : details
          ? `共 ${frameCount} 帧局部由处理器补算（${details}）`
          : `共 ${frameCount} 帧局部由处理器补算`;
    }
    return details || raw;
  }

  return raw
    .split(';')
    .map(translateFragment)
    .filter(Boolean)
    .join(locale === 'en' ? '; ' : '；');
}
