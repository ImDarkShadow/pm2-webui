import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { VirtualLogViewer } from './VirtualLogViewer.js';

describe('VirtualLogViewer', () => {
  it('renders empty message when no logs provided', () => {
    render(<VirtualLogViewer logs={[]} emptyMessage="No log records found" />);
    expect(screen.getByText('No log records found')).toBeTruthy();
  });

  it('renders log container with accessibility role="log"', () => {
    const logs = [
      { message: 'Server listening on port 3000', stream: 'stdout' },
      { message: 'Connected to database', stream: 'stdout' },
    ];
    render(<VirtualLogViewer logs={logs} />);
    expect(screen.getByRole('log')).toBeTruthy();
  });

  it('renders resume auto-scroll button when autoScroll is false', () => {
    const onAutoScrollChange = vi.fn();
    render(
      <VirtualLogViewer
        logs={['Line 1', 'Line 2']}
        autoScroll={false}
        onAutoScrollChange={onAutoScrollChange}
      />
    );

    const resumeBtn = screen.getByText('Resume Auto-Scroll');
    expect(resumeBtn).toBeTruthy();
    fireEvent.click(resumeBtn);
    expect(onAutoScrollChange).toHaveBeenCalledWith(true);
  });
});
