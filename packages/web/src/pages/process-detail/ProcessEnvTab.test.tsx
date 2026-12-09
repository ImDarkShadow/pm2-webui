import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ProcessEnvTab } from './ProcessEnvTab.js';

describe('ProcessEnvTab', () => {
  it('renders masked values by default and triggers onRevealKey on click with countdown', async () => {
    const onRevealKey = vi.fn();
    const onMaskKey = vi.fn();

    const TestParent = () => {
      const [revealed, setRevealed] = useState<Record<string, string>>({});
      return (
        <ProcessEnvTab
          envVars={{ DATABASE_URL: '••••••••', PORT: '3000' }}
          revealedKeys={revealed}
          onRevealKey={async (key) => {
            onRevealKey(key);
            setRevealed((prev) => ({ ...prev, [key]: 'postgres://user:pass@localhost:5432/db' }));
          }}
          onMaskKey={(key) => {
            onMaskKey(key);
            setRevealed((prev) => {
              const next = { ...prev };
              delete next[key];
              return next;
            });
          }}
        />
      );
    };

    render(<TestParent />);

    expect(screen.getByText('DATABASE_URL')).toBeTruthy();
    expect(screen.getByText('••••••••')).toBeTruthy();

    const revealButtons = screen.getAllByRole('button', { name: /reveal/i });
    expect(revealButtons.length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(revealButtons[0]);
    });

    expect(onRevealKey).toHaveBeenCalledWith('DATABASE_URL');
    // Plain text revealed
    expect(screen.getByText('postgres://user:pass@localhost:5432/db')).toBeTruthy();
    // 60s countdown timer started
    expect(screen.getByText('60s')).toBeTruthy();
  });

  it('displays revealed plain text value and mask button', () => {
    const onRevealKey = vi.fn().mockResolvedValue(undefined);
    const onMaskKey = vi.fn();

    render(
      <ProcessEnvTab
        envVars={{ SECRET_KEY: '••••••••' }}
        revealedKeys={{ SECRET_KEY: 'super-secret-production-token' }}
        onRevealKey={onRevealKey}
        onMaskKey={onMaskKey}
      />
    );

    expect(screen.getByText('super-secret-production-token')).toBeTruthy();
    expect(screen.getByTitle('Mask Key Immediately')).toBeTruthy();
  });

  it('masks revealed key when user clicks mask button', () => {
    const onRevealKey = vi.fn().mockResolvedValue(undefined);
    const onMaskKey = vi.fn();

    render(
      <ProcessEnvTab
        envVars={{ API_KEY: '••••••••' }}
        revealedKeys={{ API_KEY: 'secret-123' }}
        onRevealKey={onRevealKey}
        onMaskKey={onMaskKey}
      />
    );

    const maskBtn = screen.getByTitle('Mask Key Immediately');
    fireEvent.click(maskBtn);
    expect(onMaskKey).toHaveBeenCalledWith('API_KEY');
  });
});
