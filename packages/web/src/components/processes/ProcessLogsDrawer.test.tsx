import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { ProcessLogsDrawer } from './ProcessLogsDrawer.js';
import { formatUptime } from '../../utils/format.js';
import { api } from '../../api/client.js';

vi.mock('../../hooks/usePageVisibility.js', () => ({
  usePageVisibility: () => true,
}));

describe('ProcessLogsDrawer & formatUptime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders and filters LogLine objects without crashing', async () => {
    vi.spyOn(api, 'getLogs').mockResolvedValue({
      lines: [
        {
          timestamp: Date.now(),
          processName: 'api',
          stream: 'stdout',
          message: 'Server started on 3000',
          lineIndex: 1,
        },
        {
          timestamp: Date.now(),
          processName: 'api',
          stream: 'stderr',
          message: 'Unhandled rejection',
          lineIndex: 2,
        },
      ],
      total: 2,
    });

    render(
      <ProcessLogsDrawer
        isOpen={true}
        onClose={() => {}}
        process={{
          name: 'api',
          pmId: 0,
          status: 'online',
          monit: { memory: 1024, cpu: 1 },
          restarts: 0,
          unstableRestarts: 0,
          execMode: 'fork_mode',
          nodeId: 'local',
          nodeHostname: 'master',
          nodeIp: '127.0.0.1',
        }}
      />,
    );

    // VirtualLogViewer sizes its inner container to count * 24px (jsdom viewport height is 0)
    await waitFor(() => {
      const logRegion = screen.getByRole('log');
      expect((logRegion.firstElementChild as HTMLElement)?.style.height).toBe('48px');
    });

    fireEvent.click(screen.getByRole('button', { name: 'err' }));
    await waitFor(() => {
      const logRegion = screen.getByRole('log');
      expect((logRegion.firstElementChild as HTMLElement)?.style.height).toBe('24px');
    });
  });

  it('formats Unix epoch ms pm_uptime as elapsed duration', () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000 - 5 * 60 * 1000;
    expect(formatUptime(twoHoursAgo)).toBe('2h 5m');
    expect(formatUptime(45)).toBe('45s');
    expect(formatUptime(0)).toBe('0s');
  });
});
