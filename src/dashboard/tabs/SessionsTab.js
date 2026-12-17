import React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../theme.js';
import { Clickable } from '../mouse.js';
import { clientCount } from '../../tui.js';

const h = React.createElement;

export function SessionsTab({ data, selected = 0, onSelect } = {}) {
  if (!data) return h(Text, { color: theme.muted }, 'Loading…');
  if (data.length === 0) return h(Text, { color: theme.muted }, 'No unsnooze-owned mux sessions.');

  return h(Box, { flexDirection: 'column' },
    h(Text, { color: theme.muted }, `${data.length} mux session(s)`),
    h(Text, null, ' '),
    ...data.map((s, i) => {
      const sel = i === selected;
      return h(Clickable, { key: s.name + s.mux, onClick: () => onSelect?.(i), flexDirection: 'column', marginBottom: 1 },
        h(Text, null,
          h(Text, { color: theme.accent, bold: true }, sel ? '❯ ' : '  '),
          s.exited ? h(Text, { color: theme.muted }, '○ exited  ')
            : s.detached ? h(Text, { color: theme.warn }, '◐ detached')
              : h(Text, { color: theme.ok }, '● live    '),
          h(Text, { color: theme.bright, bold: sel }, ` ${s.name}`),
          h(Text, { color: theme.muted }, `  (${s.mux})  clients: ${clientCount(s)}`),
        ),
        h(Text, { color: theme.muted }, `    panes: ${s.panes?.length ? s.panes.join(', ') : '(none)'}`),
        s.attach ? h(Text, { color: theme.info }, `    attach: ${s.attach}`) : null,
        ...(s.records || []).map((r, j) =>
          h(Text, { key: j, color: theme.muted, dimColor: true },
            `    · ${r.status} ${(r.agent || '?').padEnd(6)} ${(r.cwd || '?').slice(0, 48)} pane ${r.pane ?? '-'}`),
        ),
      );
    }),
  );
}
