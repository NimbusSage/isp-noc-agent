import { describe, it, expect } from 'vitest';
import { removeOspfByAddress, type RouterRun } from '../src/temp-site/mikrotik.js';
import { planTempOspfRemove, validateTempOspfRemove } from '../src/temp-site/ospf.js';

// Synthetic ros7 detail prints. House rendering: `;;; comment` preview lines
// appear ABOVE the entry they belong to; each entry row starts with an index
// and carries `.id=*N` in detail mode (row-id source for the undo).
function detail(...blocks: string[]): string {
  return blocks.join('\n');
}

interface RemoveState {
  commands: string[];
  removedAddr: boolean;
  removedTmpl: boolean;
}

const ADDR_TWO_TEMP = detail(
  'Columns: ADDRESS, NETWORK, INTERFACE',
  ';;; TEMP-INC-OTHER-REMOVE-WHEN-REPAIRED',
  '0 D address=10.0.28.109/30 network=10.0.28.108 interface=ether1 .id=*A',
  ';;; temp from elsewhere',
  '1 D address=10.0.28.117/30 network=10.0.28.116 interface=ether2 .id=*B',
  '2 D address=10.0.28.113/30 network=10.0.28.112 interface=ether1 .id=*C',
);
const TMPL_TWO_TEMP = detail(
  'Columns: INTERFACES, AREA, NETWORKS, COST',
  '0 D interfaces=ether1 area=backbone-v2 networks=10.0.28.108/30 cost=10 type=ptp .id=*D',
  '1 D interfaces=ether2 area=backbone-v2 networks=10.0.28.116/30 cost=10 type=broadcast .id=*E',
  '2 D interfaces=ether1 area=backbone-v2 networks=10.0.28.112/30 cost=1000 type=ptp .id=*F',
);

function fakeRun(overrides: { addrPrint?: string; tmplPrint?: string; addrStays?: boolean } = {}): { run: RouterRun; state: RemoveState } {
  let addrPrint = overrides.addrPrint ?? ADDR_TWO_TEMP;
  let tmplPrint = overrides.tmplPrint ?? TMPL_TWO_TEMP;
  const state: RemoveState = { commands: [], removedAddr: false, removedTmpl: false };
  const run: RouterRun = async (cmd: string) => {
    state.commands.push(cmd);
    if (cmd.startsWith('/ip address')) {
      if (cmd.startsWith('/ip address remove') && !overrides.addrStays) {
        state.removedAddr = removedMarker();
        addrPrint = addrPrint.split('\n').filter((l) => !l.includes('address=10.0.28.113/30')).join('\n');
        function removedMarker(): boolean {
          state.removedAddr = true;
          return true;
        }
      }
      return addrPrint;
    }
    if (cmd.startsWith('/routing ospf interface-template')) {
      if (cmd.startsWith('/routing ospf interface-template remove')) {
        state.removedTmpl = true;
        tmplPrint = tmplPrint.split('\n').filter((l) => !l.includes('networks=10.0.28.112/30')).join('\n');
      }
      return tmplPrint;
    }
    return '';
  };
  return { run, state };
}

const INPUT = {
  incidentId: 'UNDO-EX-01',
  host: '10.0.0.1',
  deviceId: 'r1',
  address: '10.0.28.113/30',
  network: '10.0.28.112/30',
  routerOsVersion: 'ros7' as const,
  execute: true as const,
};

describe('temp-ospf-remove plan/validation', () => {
  it('accepts a valid undo and emits the safety plan', () => {
    const p = planTempOspfRemove(INPUT);
    expect(p.valid).toBe(true);
    expect(p.plan?.join(' ')).toMatch(/count==1|exactly ONE/i);
  });

  it('refuses addresses outside the /30, misaligned networks, and non-RFC1918 space', () => {
    // .113 belongs to 10.0.28.112/30, not to the aligned 10.0.28.124/30:
    expect(validateTempOspfRemove({ ...INPUT, network: '10.0.28.124/30' }).ok).toBe(false);
    // misaligned /30 base (not a network address) fails closed:
    expect(validateTempOspfRemove({ ...INPUT, network: '10.0.28.125/30' }).ok).toBe(false);
    expect(validateTempOspfRemove({ ...INPUT, address: '10.0.28.112/30' }).ok).toBe(false);
    expect(validateTempOspfRemove({ ...INPUT, network: '8.8.8.0/30' }).ok).toBe(false);
  });

  it('refuses ros6 with a clear operator-led message', () => {
    const p = planTempOspfRemove({ ...INPUT, routerOsVersion: 'ros6' });
    expect(p.valid).toBe(false);
    expect(p.error).toMatch(/ros7/);
  });
});

describe('removeOspfByAddress', () => {
  it('removes the exact address + matching template by exact-property find and verifies both gone', async () => {
    const { run, state } = fakeRun();
    const r = await removeOspfByAddress(run, INPUT);
    expect(r.applied).toBe(true);
    expect(r.removedAddressId).toBe('*C');
    expect(r.removedTemplateId).toBe('*F');
    expect(state.commands).toContain('/ip address remove [find where address="10.0.28.113/30"]');
    expect(state.commands).toContain('/routing ospf interface-template remove [find where networks="10.0.28.112/30" and (cost=1000 or cost=10000)]');
    expect(state.removedAddr && state.removedTmpl).toBe(true);
  });

  it('never removes by comment, CIDR range, regex or row number', async () => {
    const { run, state } = fakeRun();
    await removeOspfByAddress(run, INPUT);
    const removes = state.commands.filter((c) => c.includes('remove'));
    expect(removes.length).toBe(2);
    expect(removes.some((c) => c.includes('comment=') || c.includes('~') || /remove \d/.test(c))).toBe(false);
  });

  it('fails closed when zero entries match (already removed or wrong target)', async () => {
    const onlyOther = detail(
      '0 D address=10.0.28.109/30 network=10.0.28.108 interface=ether1 .id=*A',
    );
    const { run, state } = fakeRun({ addrPrint: onlyOther });
    await expect(removeOspfByAddress(run, INPUT)).rejects.toThrow(/no removal attempted/i);
    expect(state.removedTmpl).toBe(false);
  });

  it('fails closed when more than one entry references the target address', async () => {
    const dup = detail(
      '0 D address=10.0.28.113/30 network=10.0.28.112 interface=ether1 .id=*C',
      '1 D address=10.0.28.113/30 network=10.0.28.112 interface=ether5 .id=*Z',
    );
    const { run, state } = fakeRun({ addrPrint: dup });
    await expect(removeOspfByAddress(run, INPUT)).rejects.toThrow(/no removal attempted/i);
    expect(state.removedTmpl).toBe(false);
  });

  it('still removes correctly when the ROS7 print carries no .id row ids (live SSH output)', async () => {
    const noIdAddr = detail(
      'Columns: ADDRESS, NETWORK, INTERFACE',
      '0 D address=10.0.28.109/30 network=10.0.28.108 interface=ether1',
      '1 D address=10.0.28.117/30 network=10.0.28.116 interface=ether2',
      '2 D address=10.0.28.113/30 network=10.0.28.112 interface=ether1',
    );
    const noIdTmpl = detail(
      'Columns: INTERFACES, AREA, NETWORKS, COST',
      '0 D interfaces=ether1 area=backbone-v2 networks=10.0.28.108/30 cost=10 type=ptp',
      '1 D interfaces=ether2 area=backbone-v2 networks=10.0.28.112/30 cost=1000 type=ptp',
    );
    const { run, state } = fakeRun({ addrPrint: noIdAddr, tmplPrint: noIdTmpl });
    const r = await removeOspfByAddress(run, INPUT);
    expect(r.applied).toBe(true);
    expect(r.removedAddressId).toBeNull();
    expect(r.removedTemplateId).toBeNull();
    expect(state.commands).toContain('/ip address remove [find where address="10.0.28.113/30"]');
    expect(state.removedAddr && state.removedTmpl).toBe(true);
  });

  it('fails closed when the matched template lacks a temp cost lock', async () => {
    const prodTmpl = detail('0 D interfaces=ether1 area=backbone-v2 networks=10.0.28.112/30 cost=10 type=ptp .id=*F');
    const { run, state } = fakeRun({ tmplPrint: prodTmpl });
    await expect(removeOspfByAddress(run, INPUT)).rejects.toThrow(/production template/i);
    expect(state.removedAddr).toBe(false);
  });

  it('reports removal uncertainty when the verify readback still shows the address', async () => {
    let tmplRemoved = false;
    const run: RouterRun = async (cmd: string) => {
      // The removal "succeeds" but the address re-print still shows the entry.
      if (cmd === '/ip address print detail') return ADDR_TWO_TEMP;
      if (cmd.startsWith('/ip address remove')) return '';
      if (cmd === '/routing ospf interface-template print detail') {
        if (tmplRemoved) return TMPL_TWO_TEMP.split('\n').filter((l) => !l.includes('networks=10.0.28.112/30')).join('\n');
        return TMPL_TWO_TEMP;
      }
      if (cmd.startsWith('/routing ospf interface-template remove')) { tmplRemoved = true; return ''; }
      return '';
    };
    const r = await removeOspfByAddress(run, INPUT);
    expect(r.applied).toBe(false);
    expect(r.detail).toMatch(/uncertain/i);
  });

  it('refuses ros6 outright', async () => {
    const { run, state } = fakeRun();
    await expect(removeOspfByAddress(run, { ...INPUT, routerOsVersion: 'ros6' })).rejects.toThrow(/ros7-only/);
    expect(state.commands).toHaveLength(0);
  });
});
