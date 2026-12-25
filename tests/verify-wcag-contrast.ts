import path from 'node:path';
import { deleteProject } from '../src/core/projectStore';
import { SessionEngine } from '../src/server/SessionEngine';
import { type CdpClient, ElectronCdpSession } from './cdp-test-harness';
import { cleanDir, TEST_DATA_ROOT } from './test-helpers';

const SKIN_FAMILIES = ['liquid-glass', 'constructivism', 'studio', 'minimalism'] as const;
const SKIN_MODES = ['dark', 'light'] as const;

interface ContrastViolation {
  skin: string;
  view: string;
  selector: string;
  text: string;
  fgHex: string;
  bgHex: string;
  ratio: number;
  required: number;
  fontSizePx: number;
  fontWeight: number;
}

interface ContrastAuditResult {
  checkedCount: number;
  violations: ContrastViolation[];
}

async function auditCurrentView(
  cdp: CdpClient,
  skinLabel: string,
  viewLabel: string,
  rootSelector = 'body',
): Promise<ContrastAuditResult> {
  const expr = `(() => {
    const SKIN_LABEL = ${JSON.stringify(skinLabel)};
    const VIEW_LABEL = ${JSON.stringify(viewLabel)};
    const ROOT_SEL = ${JSON.stringify(rootSelector)};

    const parseRgba = (str) => {
      if (!str || str === 'transparent') return [0, 0, 0, 0];
      const m = str.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\/\\s]+([\\d.]+%?))?\\s*\\)/i);
      if (m) {
        let a = 1;
        if (m[4] !== undefined) {
          a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        }
        return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), Math.max(0, Math.min(1, a))];
      }
      const c = document.createElement('canvas');
      const ctx = c.getContext('2d');
      if (!ctx) return [0, 0, 0, 0];
      ctx.fillStyle = 'rgba(0,0,0,0)';
      ctx.fillStyle = str;
      const norm = ctx.fillStyle;
      if (norm.startsWith('#')) {
        const hex = norm.slice(1);
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return [r, g, b, 1];
      }
      const m2 = norm.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\/\\s]+([\\d.]+))?/i);
      if (!m2) return [0, 0, 0, 0];
      return [parseFloat(m2[1]), parseFloat(m2[2]), parseFloat(m2[3]), m2[4] !== undefined ? parseFloat(m2[4]) : 1];
    };

    const blendOver = (fg, bg) => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
      ];
    };

    const toHex = (rgb) => {
      const clamp = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
      return '#' + clamp(rgb[0]) + clamp(rgb[1]) + clamp(rgb[2]);
    };

    const srgbToLin = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };

    const relLum = (rgb) => {
      return 0.2126 * srgbToLin(rgb[0]) + 0.7152 * srgbToLin(rgb[1]) + 0.0722 * srgbToLin(rgb[2]);
    };

    const contrast = (c1, c2) => {
      const l1 = relLum(c1);
      const l2 = relLum(c2);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return (hi + 0.05) / (lo + 0.05);
    };

    const extractGradientColor = (bgImg) => {
      if (!bgImg || bgImg === 'none' || !bgImg.includes('gradient(')) return null;
      const matches = bgImg.match(/rgba?\\([^)]+\\)|#[0-9a-fA-F]{3,8}/g);
      if (!matches || matches.length === 0) return null;
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (const tok of matches) {
        const parsed = parseRgba(tok);
        if (parsed[3] > 0.01) {
          r += parsed[0]; g += parsed[1]; b += parsed[2]; a += parsed[3]; n++;
        }
      }
      if (n === 0) return null;
      return [r / n, g / n, b / n, a / n];
    };

    const getSelector = (el) => {
      const parts = [];
      let cur = el;
      for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id) {
          seg += '#' + cur.id;
          parts.unshift(seg);
          break;
        }
        const cls = typeof cur.className === 'string'
          ? cur.className.trim().split(/\\s+/).filter((c) => c && !c.startsWith('is-')).slice(0, 2)
          : [];
        if (cls.length) seg += '.' + cls.join('.');
        parts.unshift(seg);
        cur = cur.parentElement;
      }
      return parts.join(' > ');
    };

    const isVisibleElement = (el) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.getAttribute('aria-hidden') === 'true') return false;
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.01) {
          return false;
        }
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0.5 || rect.height <= 0.5) return false;
      if (rect.right <= 0 || rect.left >= window.innerWidth || rect.bottom <= 0 || rect.top >= window.innerHeight) {
        return false;
      }
      return true;
    };

    const compositedBg = (el) => {
      const chain = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        chain.unshift(cur);
        cur = cur.parentElement;
      }
      const theme = document.documentElement.getAttribute('data-theme');
      let acc = theme === 'light' ? [255, 255, 255, 1] : [18, 18, 22, 1];
      for (const node of chain) {
        const cs = getComputedStyle(node);
        const nodeOpacity = Math.max(0, Math.min(1, parseFloat(cs.opacity) || 1));
        const bgCol = parseRgba(cs.backgroundColor);
        if (bgCol[3] > 0.001) {
          acc = blendOver([bgCol[0], bgCol[1], bgCol[2], bgCol[3] * nodeOpacity], acc);
        }
        const gradCol = extractGradientColor(cs.backgroundImage);
        if (gradCol && gradCol[3] > 0.001) {
          acc = blendOver([gradCol[0], gradCol[1], gradCol[2], gradCol[3] * nodeOpacity], acc);
        }
      }
      return acc;
    };

    const rootEl = document.querySelector(ROOT_SEL) || document.body;
    const allEls = [rootEl, ...rootEl.querySelectorAll('*')];
    const violations = [];
    let checkedCount = 0;

    for (const el of allEls) {
      if (!(el instanceof HTMLElement)) continue;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'OPTION' || tag === 'SVG' || tag === 'CANVAS') {
        continue;
      }
      if (el.closest('svg, [aria-hidden="true"], [disabled], [aria-disabled="true"]')) continue;
      if (el.classList.contains('zrjd-timeline-ruler') || el.classList.contains('zrjd-ruler-tick')) {
        // Check ruler labels normally if visible, skip canvas
      }

      let hasDirectText = false;
      let directText = '';
      for (const child of el.childNodes) {
        if (child.nodeType === 3) {
          const t = (child.nodeValue || '').trim();
          if (t.length > 0) {
            hasDirectText = true;
            directText += (directText ? ' ' : '') + t;
          }
        }
      }
      if (!hasDirectText && (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA')) {
        const val = (el.value || '').trim();
        if (val.length > 0 && el.type !== 'range' && el.type !== 'checkbox' && el.type !== 'color') {
          hasDirectText = true;
          directText = val;
        }
      }
      if (!hasDirectText) continue;
      if (!isVisibleElement(el)) continue;

      const cs = getComputedStyle(el);
      const bg = compositedBg(el);
      const rawFg = parseRgba(cs.color);
      const elOpacity = Math.max(0, Math.min(1, parseFloat(cs.opacity) || 1));
      const fg = blendOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * elOpacity], bg);

      const fontSize = parseFloat(cs.fontSize) || 13;
      const fontWeight = parseInt(cs.fontWeight, 10) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const required = isLarge ? 3.0 : 4.5;
      const ratio = contrast(fg, bg);
      checkedCount++;

      if (ratio + 1e-6 < required) {
        violations.push({
          skin: SKIN_LABEL,
          view: VIEW_LABEL,
          selector: getSelector(el),
          text: directText.slice(0, 40),
          fgHex: toHex(fg),
          bgHex: toHex(bg),
          ratio: Number(ratio.toFixed(2)),
          required,
          fontSizePx: Number(fontSize.toFixed(1)),
          fontWeight,
        });
      }
    }

    return { checkedCount, violations };
  })()`;
  return cdp.evalJs<ContrastAuditResult>(expr);
}

const SKIN_DISPLAY_MAP: Record<(typeof SKIN_FAMILIES)[number], string[]> = {
  'liquid-glass': ['毛玻璃', 'Frosted Glass', '液态玻璃', 'Liquid Glass'],
  constructivism: ['构成主义', 'Constructivism'],
  studio: ['黑白工作室', 'Studio'],
  minimalism: ['极简主义', 'Minimalism'],
};

async function applySkinViaUi(
  cdp: CdpClient,
  family: (typeof SKIN_FAMILIES)[number],
  mode: (typeof SKIN_MODES)[number],
): Promise<void> {
  const hasSkinPicker = await cdp.evalJs<boolean>(`Boolean(document.querySelector('.zrjd-skin-picker-trigger'))`);
  if (hasSkinPicker) {
    await cdp.evalJs(`document.querySelector('.zrjd-skin-picker-trigger').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-skin-picker-popover'))`,
      'SkinPicker popover opened',
    );
    await cdp.evalJs(`(() => {
      const skinBtn = document.querySelector('[data-skin-choice="${family}"]');
      if (!skinBtn) throw new Error('Skin choice ${family} missing');
      skinBtn.click();
      const modeBtns = [...document.querySelectorAll('.zrjd-skin-picker-mode-btn')];
      const targetMode = modeBtns.find((b) =>
        '${mode}' === 'dark'
          ? (b.textContent || '').includes('深色') || (b.textContent || '').includes('Dark')
          : (b.textContent || '').includes('浅色') || (b.textContent || '').includes('Light')
      );
      if (!targetMode) throw new Error('Mode button ${mode} missing');
      targetMode.click();
      document.querySelector('.zrjd-skin-picker-backdrop')?.click();
    })()`);
  } else {
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        (b.getAttribute('title') || '').includes('偏好与缓存设置') ||
        (b.getAttribute('title') || '').includes('Settings') ||
        (b.textContent || '').trim() === '设置' ||
        (b.textContent || '').trim() === 'Settings'
      );
      if (!btn) throw new Error('Dashboard Settings button missing');
      btn.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal-lg'))`, 'Dashboard SettingsModal opened');
    const labels = SKIN_DISPLAY_MAP[family];
    await cdp.evalJs(`(() => {
      const modal = document.querySelector('.zrjd-modal-lg');
      if (!modal) throw new Error('SettingsModal missing');
      const modeBtn = [...modal.querySelectorAll('.zrjd-chip')].find((b) =>
        '${mode}' === 'dark'
          ? (b.textContent || '').includes('深色') || (b.textContent || '').includes('Dark')
          : (b.textContent || '').includes('浅色') || (b.textContent || '').includes('Light')
      );
      if (!modeBtn) throw new Error('Settings mode chip ${mode} missing');
      modeBtn.click();
      const labels = ${JSON.stringify(labels)};
      const cardBtn = [...modal.querySelectorAll('button')].find((b) => {
        const strong = b.querySelector('strong')?.textContent?.trim() || '';
        return labels.includes(strong);
      });
      if (!cardBtn) throw new Error('Settings skin card ${family} missing');
      cardBtn.click();
      modal.querySelector('button[aria-label="关闭"], button[aria-label="Close"]')?.click();
    })()`);
    await cdp.waitFor(`!document.querySelector('.zrjd-modal-lg')`, 'Dashboard SettingsModal closed');
  }
  await cdp.waitFor(
    `document.documentElement.getAttribute('data-skin') === '${family}' && document.documentElement.getAttribute('data-theme') === '${mode}'`,
    `Skin attributes set to ${family}/${mode}`,
  );
  await new Promise((r) => setTimeout(r, 140));
}

async function main(): Promise<void> {
  const workDir = await cleanDir(path.join(TEST_DATA_ROOT, 'wcag_contrast_data'));
  const dataDir = await cleanDir(path.join(workDir, 'data'));

  // Seed one active project with a text clip and one soft-deleted project in Trash
  const engine = new SessionEngine({ dataDir });
  const activeProj = (await engine.executeTool('create_project', { name: 'WCAG Active Project', fps: 30 }, 'ui')) as { id: string };
  await engine.executeTool('edit_item', {
    projectId: activeProj.id,
    autoCommit: true,
    adds: [
      { type: 'text', track: 'V1', startFrame: 0, durationInFrames: 90, text: '字幕对比度测试文本' },
    ],
  }, 'ui');

  const trashProj = (await engine.executeTool('create_project', { name: 'WCAG Trash Target', fps: 30 }, 'ui')) as { id: string };
  await deleteProject(trashProj.id, { hard: false, dataDir });

  const allViolations: ContrastViolation[] = [];
  let totalChecked = 0;

  const session = await ElectronCdpSession.launch({ dataDir, viewport: { width: 1440, height: 900 } });
  const cdp = session.cdp;
  try {
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-dashboard') && document.querySelector('.zrjd-project-card'))`,
      'ProjectDashboard loaded with seeded project',
    );

    // Phase A: Dashboard + Trash + Permanent Delete Confirmation Modal across all 8 skins
    console.log('=== [1/2] Auditing Dashboard & Permanent Delete Modal across 8 skins ===');
    for (const family of SKIN_FAMILIES) {
      for (const mode of SKIN_MODES) {
        const skinLabel = `${family}/${mode}`;
        await applySkinViaUi(cdp, family, mode);

        const dashAudit = await auditCurrentView(cdp, skinLabel, 'Dashboard-Projects', '.zrjd-dashboard');
        totalChecked += dashAudit.checkedCount;
        allViolations.push(...dashAudit.violations);

        // Open Trash tab and Permanent Delete confirmation modal
        await cdp.evalJs(`(() => {
          const tabs = [...document.querySelectorAll('.zrjd-tab-btn')];
          const trashBtn = tabs.find((b) => (b.textContent || '').includes('回收站') || (b.textContent || '').includes('Trash'));
          if (!trashBtn) throw new Error('Trash tab button not found');
          trashBtn.click();
        })()`);
        await cdp.waitFor(
          `Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-danger'))`,
          'Trash project actions visible',
        );
        await cdp.evalJs(`(() => {
          const delBtn = [...document.querySelectorAll('.zrjd-project-actions button')].find((b) =>
            (b.textContent || '').includes('彻底删除') || (b.textContent || '').includes('Delete Permanently')
          );
          if (!delBtn) throw new Error('Permanent delete trigger missing');
          delBtn.click();
        })()`);
        await cdp.waitFor(
          `Boolean(document.querySelector('[data-delete-confirm-modal="true"]'))`,
          'Delete confirm modal visible',
        );
        const modalAudit = await auditCurrentView(
          cdp,
          skinLabel,
          'Dashboard-DeleteConfirmModal',
          '[data-delete-confirm-modal="true"]',
        );
        totalChecked += modalAudit.checkedCount;
        allViolations.push(...modalAudit.violations);

        // Close modal and return to active projects tab
        await cdp.evalJs(`(() => {
          const cancelBtn = [...document.querySelectorAll('[data-delete-confirm-modal="true"] .zrjd-modal-footer button')][0];
          cancelBtn?.click();
          const tabs = [...document.querySelectorAll('.zrjd-tab-btn')];
          tabs[0]?.click();
        })()`);
        await cdp.waitFor(
          `!document.querySelector('[data-delete-confirm-modal="true"]') && Boolean(document.querySelector('.zrjd-project-actions .zrjd-btn-primary'))`,
          'Returned to Dashboard projects tab',
        );
      }
    }

    // Open active project into Workspace
    await cdp.evalJs(`(() => {
      const openBtn = document.querySelector('.zrjd-project-actions .zrjd-btn-primary');
      if (!openBtn) throw new Error('Open project button missing');
      openBtn.click();
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.zrjd-workspace') && document.querySelector('.zrjd-topbar') && document.querySelector('.zrjd-timeline-pane') && document.querySelector('.zrjd-inspector'))`,
      'Editor Workspace loaded',
    );
    // Select clip on timeline so Inspector shows clip controls too
    await cdp.evalJs(`(() => {
      const clip = document.querySelector('.zrjd-clip');
      clip?.click();
    })()`);
    await new Promise((r) => setTimeout(r, 150));

    // Phase B: Workspace, Narrow Drawer (1024x680), Settings (incl AI & Updates tabs), Export, McpGuide across all 8 skins
    console.log('=== [2/2] Auditing Workspace, Narrow Drawer (1024x680) & All Modals/Drawers across 8 skins ===');
    for (const family of SKIN_FAMILIES) {
      for (const mode of SKIN_MODES) {
        const skinLabel = `${family}/${mode}`;
        await cdp.setViewport(1440, 900);
        await applySkinViaUi(cdp, family, mode);

        const wsAudit = await auditCurrentView(cdp, skinLabel, 'Workspace-1440x900', 'body');
        totalChecked += wsAudit.checkedCount;
        allViolations.push(...wsAudit.violations);

        // Narrow viewport 1024x680 auto-collapsed Inspector drawer
        await cdp.setViewport(1024, 680);
        await cdp.waitFor(
          `Boolean(document.querySelector('[data-inspector-drawer="true"]') && document.querySelector('[data-inspector-drawer-toggle="true"]'))`,
          `Narrow drawer controls active on ${skinLabel}`,
        );
        await cdp.evalJs(`document.querySelector('[data-inspector-drawer-toggle="true"]').click()`);
        await cdp.waitFor(
          `document.querySelector('[data-inspector-drawer="true"]')?.getAttribute('data-drawer-open') === 'true'`,
          `Narrow drawer opened on ${skinLabel}`,
        );
        await new Promise((r) => setTimeout(r, 240));
        const drawerAudit = await auditCurrentView(cdp, skinLabel, 'Narrow-1024x680-InspectorDrawer', '[data-inspector-drawer="true"]');
        totalChecked += drawerAudit.checkedCount;
        allViolations.push(...drawerAudit.violations);

        // Close narrow drawer and restore 1440x900
        await cdp.evalJs(`document.querySelector('.zrjd-inspector-drawer-scrim')?.click()`);
        await cdp.setViewport(1440, 900);

        // SettingsModal (Appearance, Local AI, Updates tabs)
        await cdp.evalJs(`(() => {
          const btn = document.querySelector('button[aria-label="设置"], button[aria-label="Settings"]');
          if (!btn) throw new Error('TopBar settings button missing');
          btn.click();
        })()`);
        await cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal-lg'))`, 'SettingsModal opened');
        for (const tabHint of ['外观', '本地智能', '软件更新']) {
          await cdp.evalJs(`(() => {
            const btn = [...document.querySelectorAll('.zrjd-modal-lg .zrjd-chip')].find((b) =>
              (b.textContent || '').includes(${JSON.stringify(tabHint)})
            );
            btn?.click();
          })()`);
          await new Promise((r) => setTimeout(r, 90));
          const setAudit = await auditCurrentView(cdp, skinLabel, `SettingsModal-${tabHint}`, '.zrjd-modal-lg');
          totalChecked += setAudit.checkedCount;
          allViolations.push(...setAudit.violations);
        }
        await cdp.evalJs(`document.querySelector('.zrjd-modal-lg button[aria-label="关闭"], .zrjd-modal-lg button[aria-label="Close"]')?.click()`);
        await cdp.waitFor(`!document.querySelector('.zrjd-modal-lg')`, 'SettingsModal closed');

        // ExportModal
        await cdp.evalJs(`document.querySelector('.zrjd-topbar-export')?.click()`);
        await cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal'))`, 'ExportModal opened');
        const expAudit = await auditCurrentView(cdp, skinLabel, 'ExportModal', '.zrjd-modal');
        totalChecked += expAudit.checkedCount;
        allViolations.push(...expAudit.violations);
        await cdp.evalJs(`document.querySelector('.zrjd-modal button[aria-label="关闭"], .zrjd-modal button[aria-label="Close"]')?.click()`);
        await cdp.waitFor(`!document.querySelector('.zrjd-modal')`, 'ExportModal closed');

        // McpGuideModal
        await cdp.evalJs(`(() => {
          const btn = document.querySelector('button[aria-label="智能助手连接"], button[aria-label="Assistant Connection"]');
          if (!btn) throw new Error('TopBar MCP button missing');
          btn.click();
        })()`);
        await cdp.waitFor(`Boolean(document.querySelector('.zrjd-modal'))`, 'McpGuideModal opened');
        const mcpAudit = await auditCurrentView(cdp, skinLabel, 'McpGuideModal', '.zrjd-modal');
        totalChecked += mcpAudit.checkedCount;
        allViolations.push(...mcpAudit.violations);
        await cdp.evalJs(`document.querySelector('.zrjd-modal button[aria-label="关闭"], .zrjd-modal button[aria-label="Close"]')?.click()`);
        await cdp.waitFor(`!document.querySelector('.zrjd-modal')`, 'McpGuideModal closed');
      }
    }

    console.log(`WCAG contrast audit inspected ${totalChecked} visible text nodes across 8 skins.`);
    if (allViolations.length > 0) {
      const grouped = allViolations.slice(0, 60);
      console.error(`WCAG CONTRAST VIOLATIONS FOUND (${allViolations.length} total, showing first ${grouped.length}):`);
      for (const v of grouped) {
        console.error(
          `  [${v.skin} | ${v.view}] ratio=${v.ratio} (<${v.required}) fg=${v.fgHex} bg=${v.bgHex} size=${v.fontSizePx}px w=${v.fontWeight} sel="${v.selector}" text="${v.text}"`,
        );
      }
      throw new Error(`WCAG AA contrast audit failed with ${allViolations.length} violation(s)`);
    }
    console.log(`PASS: Zero WCAG AA contrast violations across all 8 skins (${totalChecked} elements checked).`);
  } finally {
    await session.close({
      method: 'browser',
      timeoutMs: 6000,
      requireZeroExit: false,
      verifyNoOrphans: true,
      label: 'WCAGContrast',
    });
  }
}

main().catch((err) => {
  console.error('verify-wcag-contrast FAILED:', err);
  process.exit(1);
});
