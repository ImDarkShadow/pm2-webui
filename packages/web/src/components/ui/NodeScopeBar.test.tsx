import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NodeScopeBar } from './NodeScopeBar.js';
import { useNodeStore } from '../../store/nodeStore.js';

describe('NodeScopeBar', () => {
  it('renders cluster-wide option and nodes count', () => {
    useNodeStore.setState({
      nodes: [
        {
          id: 'node-1',
          hostname: 'worker-node-1',
          ipAddress: '192.168.1.10',
          isMaster: false,
          status: 'online',
          cpuCores: 8,
          createdAt: Date.now(),
        } as any,
      ],
      selectedNodeId: null,
    });

    render(<NodeScopeBar allowClusterWide={true} />);

    expect(screen.getByText(/Cluster-Wide View/i)).toBeTruthy();
    expect(screen.getByText(/worker-node-1/i)).toBeTruthy();
    expect(screen.getAllByText(/Online/i).length).toBeGreaterThan(0);
  });

  it('changes selected node on select change', () => {
    useNodeStore.setState({
      nodes: [
        {
          id: 'node-2',
          hostname: 'prod-api-1',
          ipAddress: '10.0.0.5',
          isMaster: true,
          status: 'online',
          cpuCores: 4,
          createdAt: Date.now(),
        } as any,
      ],
      selectedNodeId: null,
    });

    render(<NodeScopeBar allowClusterWide={true} />);

    const select = screen.getByRole('combobox');
    fireEvent.change(select, { target: { value: 'node-2' } });

    expect(useNodeStore.getState().selectedNodeId).toBe('node-2');
  });
});
