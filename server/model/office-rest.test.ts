import { describe, expect, it } from 'vitest';
import { REST_ROOM_ID } from '../../shared/rest-room';
import { setQuiet } from '../log';
import { NameStore } from './names';
import { Office } from './office';
import { toolRoomOf } from './rooms';

setQuiet(true);

function makeOffice(opts: { byTool?: boolean; restIdleMs?: number } = {}) {
  let clock = 1_000_000;
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: clock,
    accounts: () => [],
    sources: () => [],
    accountName: () => undefined,
    now: () => clock,
    roomOf: opts.byTool ? toolRoomOf : undefined,
    restIdleMs: opts.restIdleMs,
  });
  const add = (id: string, provider: 'claude' | 'codex' | 'external', cwd: string, status: 'working' | 'idle' = 'working') =>
    office.addMain({ id, provider, account: provider, sessionId: id, cwd, role: 'x', startedAt: clock, status });
  const room = (id: string) => office.roomName(office.get(id)!.roomId);
  return { office, add, room, advance: (ms: number) => (clock += ms) };
}

describe('sala por ferramenta', () => {
  it('Claude e Codex ficam cada um na sua sala, qualquer que seja o projeto', () => {
    const { add, room } = makeOffice({ byTool: true });
    add('c1', 'claude', '/p/a');
    add('c2', 'claude', '/p/b');
    add('x1', 'codex', '/p/a');
    add('o1', 'external', '/p/OpenBot');
    expect([room('c1'), room('c2'), room('x1'), room('o1')]).toEqual(['Claude', 'Claude', 'Codex', 'OpenBot']);
  });

  it('sem a opção, a sala continua sendo a pasta do projeto', () => {
    const { add, room } = makeOffice();
    add('c1', 'claude', '/p/a');
    add('x1', 'codex', '/p/a');
    expect([room('c1'), room('x1')]).toEqual(['a', 'a']);
  });

  it('mudar de pasta não tira o agente da sala da ferramenta', () => {
    const { office, add, room } = makeOffice({ byTool: true });
    add('c1', 'claude', '/p/a');
    office.moveMain('c1', '/p/b');
    expect(room('c1')).toBe('Claude');
  });
});

describe('descanso nas áreas comuns', () => {
  it('ocioso há um tempo vai para as áreas comuns e volta ao trabalhar', () => {
    const { office, add, room, advance } = makeOffice({ byTool: true, restIdleMs: 120_000 });
    add('c1', 'claude', '/p/a');
    add('c2', 'claude', '/p/a');
    office.setStatus('c1', 'idle');
    advance(60_000);
    office.tick();
    expect(room('c1')).toBe('Claude');
    advance(61_000);
    office.tick();
    expect(office.get('c1')!.roomId).toBe(REST_ROOM_ID);
    expect(room('c2')).toBe('Claude'); // quem trabalha fica na sala de produção
    expect(office.commit().snapshot.rooms.map((r) => r.name)).toEqual(['Claude']);

    office.setStatus('c1', 'working');
    expect(room('c1')).toBe('Claude');
  });

  it('o subagente acompanha o principal', () => {
    const { office, add, advance } = makeOffice({ byTool: true, restIdleMs: 1000 });
    add('c1', 'claude', '/p/a');
    office.addSub({ id: 's1', parentId: 'c1', sessionId: 'c1', role: 'Sub', background: false, startedAt: 1_000_000 });
    office.setStatus('c1', 'idle');
    advance(2000);
    office.tick();
    expect(office.get('s1')!.roomId).toBe(REST_ROOM_ID);
  });

  it('sem restIdleMs, ninguém descansa', () => {
    const { office, add, room, advance } = makeOffice({ byTool: true });
    add('c1', 'claude', '/p/a', 'idle');
    advance(3_600_000);
    office.tick();
    expect(room('c1')).toBe('Claude');
  });
});
