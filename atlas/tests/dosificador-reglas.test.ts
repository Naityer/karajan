import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONFIG_BASE, normalizarConfig } from '../src/dosificador-config';
import { DIA, HORA, cumpleCondicion, decidir, lineaObjetivoPct, margenesEfectivos, pacing, type EntradaDosificador } from '../src/dosificador';

// Miércoles 4 nov 2026 12:00 UTC; el reinicio semanal es el domingo 8 a las 12:00 UTC (zona del horario: Europe/Madrid, UTC+1 en noviembre).
const AHORA = Date.UTC(2026, 10, 4, 12, 0, 0);
const REINICIO = AHORA + 4 * DIA;
const INICIO = REINICIO - 7 * DIA;
const H = CONFIG_BASE.horario;

describe('reglas de reserva: condiciones', () => {
  it('una condición vacía no se cumple nunca', () => {
    assert.equal(cumpleCondicion({}, H, { ahora: AHORA, reinicio: REINICIO, usadoPct: 10 }), false);
  });
  it('renovacion: solo el día (local) del reinicio', () => {
    assert.equal(cumpleCondicion({ renovacion: true }, H, { ahora: AHORA, reinicio: REINICIO, usadoPct: 10 }), false);
    assert.equal(cumpleCondicion({ renovacion: true }, H, { ahora: REINICIO - 2 * HORA, reinicio: REINICIO, usadoPct: 10 }), true);
    assert.equal(cumpleCondicion({ renovacion: true }, H, { ahora: AHORA, reinicio: null, usadoPct: 10 }), false);
  });
  it('ultimasHoras: faltan como mucho N horas', () => {
    assert.equal(cumpleCondicion({ ultimasHoras: 24 }, H, { ahora: REINICIO - 20 * HORA, reinicio: REINICIO, usadoPct: 0 }), true);
    assert.equal(cumpleCondicion({ ultimasHoras: 24 }, H, { ahora: AHORA, reinicio: REINICIO, usadoPct: 0 }), false);
  });
  it('días y franja horaria (hora local, la franja puede cruzar la medianoche)', () => {
    const o = { ahora: AHORA, reinicio: REINICIO, usadoPct: 0 }; // miércoles 13:00 local
    assert.equal(cumpleCondicion({ dias: [3] }, H, o), true);
    assert.equal(cumpleCondicion({ dias: [1, 2] }, H, o), false);
    assert.equal(cumpleCondicion({ desdeHora: 9, hastaHora: 18 }, H, o), true);
    assert.equal(cumpleCondicion({ desdeHora: 22, hastaHora: 6 }, H, o), false);
    assert.equal(cumpleCondicion({ dias: [3], desdeHora: 22, hastaHora: 6 }, H, o), false);
  });
  it('según el % usado (y sin dato no se cumple)', () => {
    const o = (usadoPct: number | null) => ({ ahora: AHORA, reinicio: REINICIO, usadoPct });
    assert.equal(cumpleCondicion({ usadoMinPct: 80 }, H, o(85)), true);
    assert.equal(cumpleCondicion({ usadoMinPct: 80 }, H, o(50)), false);
    assert.equal(cumpleCondicion({ usadoMaxPct: 30 }, H, o(null)), false);
  });
});

describe('reglas de reserva: márgenes efectivos', () => {
  const cfg = normalizarConfig({
    reservaReglas: [
      { nombre: 'Día de renovación', cuando: { renovacion: true }, margenPct: 0, margen5hPct: 0 },
      { nombre: 'Casi gastado', cuando: { usadoMinPct: 80 }, margenPct: 25 },
    ],
  });
  it('la primera regla que se cumple manda; sin ninguna, los márgenes generales', () => {
    assert.deepEqual(margenesEfectivos(cfg, { ahora: AHORA, reinicio: REINICIO, usadoPct: 10 }), { semanalPct: 10, ventana5hPct: 10, regla: null });
    assert.deepEqual(margenesEfectivos(cfg, { ahora: REINICIO - 2 * HORA, reinicio: REINICIO, usadoPct: 90 }), { semanalPct: 0, ventana5hPct: 0, regla: 'Día de renovación' });
    assert.deepEqual(margenesEfectivos(cfg, { ahora: AHORA, reinicio: REINICIO, usadoPct: 90 }), { semanalPct: 25, ventana5hPct: 10, regla: 'Casi gastado' });
  });
  it('el margen de la regla sube el techo del pacing (el día de renovación se puede gastar lo que falta)', () => {
    const sem = [...cfg.planes['claude']!.ventanas].sort((a, b) => b.duracionMin - a.duracionMin)[0]!;
    const base = { usadoPct: 50, reinicio: REINICIO, ahora: REINICIO - 2 * HORA, reservaPct: 0 };
    assert.equal(pacing(cfg, sem, base).techoPct, 90);
    assert.equal(pacing(cfg, sem, { ...base, margenPct: 0 }).techoPct, 100);
  });
  it('normalizarConfig: por defecto sin reglas ni objetivos, y recorta y limpia lo que no entiende', () => {
    assert.deepEqual(CONFIG_BASE.reservaReglas, []);
    assert.deepEqual(normalizarConfig(null).reservaObjetivos, []);
    const c = normalizarConfig({ reservaReglas: [{ cuando: { dias: [9, 'x', 3, 3], ultimasHoras: 999 }, margenPct: 150 }, 'basura'], reservaObjetivos: [{ dia: 8, hora: 30, usadoPct: -5 }] });
    assert.equal(c.reservaReglas.length, 2);
    assert.deepEqual(c.reservaReglas[0], { nombre: 'Regla 1', cuando: { ultimasHoras: 168, dias: [6, 0, 3] }, margenPct: 100, margen5hPct: null });
    assert.deepEqual(c.reservaReglas[1]!.cuando, {});
    assert.deepEqual(c.reservaObjetivos, [{ dia: 6, hora: 23, usadoPct: 0 }]);
  });
});

describe('objetivos de gasto: línea ideal por tramos', () => {
  // Lunes 2 nov 00:00 hora de Madrid = domingo 1 nov 23:00 UTC.
  const cfg = normalizarConfig({ reservaObjetivos: [{ dia: 1, hora: 0, usadoPct: 40 }] });
  const lunes = Date.UTC(2026, 10, 1, 23, 0, 0);
  const l = (ahora: number) => lineaObjetivoPct(cfg, { inicio: INICIO, reinicio: REINICIO, ahora, finPct: 90 });
  it('0 al inicio, el objetivo en su instante y el tope al reinicio, con tramos lineales', () => {
    assert.equal(l(INICIO), 0);
    assert.ok(Math.abs(l(lunes)! - 40) < 1e-9);
    assert.ok(Math.abs(l(lunes + (REINICIO - lunes) / 2)! - 65) < 1e-9);
    assert.equal(l(REINICIO), 90);
  });
  it('sin objetivos devuelve null (manda la recta de siempre)', () => {
    assert.equal(lineaObjetivoPct(CONFIG_BASE, { inicio: INICIO, reinicio: REINICIO, ahora: AHORA, finPct: 90 }), null);
  });
  it('un objetivo por encima del tope se recorta y la línea nunca decrece', () => {
    const c = normalizarConfig({ reservaObjetivos: [{ dia: 1, hora: 0, usadoPct: 100 }, { dia: 2, hora: 0, usadoPct: 10 }] });
    const v = (ahora: number) => lineaObjetivoPct(c, { inicio: INICIO, reinicio: REINICIO, ahora, finPct: 90 })!;
    assert.ok(Math.abs(v(lunes) - 90) < 1e-9);
    assert.ok(v(lunes + 2 * DIA) >= 90);
  });
  it('el pacing usa la línea por tramos: con el objetivo del lunes, el miércoles se va "por delante" antes que con la recta', () => {
    const sem = [...cfg.planes['claude']!.ventanas].sort((a, b) => b.duracionMin - a.duracionMin)[0]!;
    const o = { usadoPct: 60, reinicio: REINICIO, ahora: AHORA, reservaPct: 0 };
    const conObjetivo = pacing(cfg, sem, o).lineaPct!;
    const recta = pacing(CONFIG_BASE, sem, o).lineaPct!;
    assert.ok(conObjetivo !== recta);
    assert.ok(conObjetivo > 40 && conObjetivo < 90);
  });
});

describe('sin reserva ni frenos (0 y 0)', () => {
  // El caso real del 27 de diciembre: 79 % usado a 2 d 4 h de renovar (línea ideal, 62-69 %): con 10 y 10 se retrasaba 360 min.
  const reinicio = AHORA + 2 * DIA + 4 * HORA;
  const entrada = (semanal: number, sesion = 11): EntradaDosificador => ({
    ahora: AHORA, leido: new Date(AHORA - 60_000).toISOString(),
    tareas: [{ id: 't1', prioridad: 'normal', creada: AHORA - HORA, programada: null, agente: 'claude' }],
    equipos: [{ id: 'local', disponible: true, enCurso: { claude: 0 }, repos: [] }], agentes: { claude: { disponible: true, enCurso: 0 } },
    uso: { claude: { semanal, sesion, reinicio: new Date(reinicio).toISOString(), reinicioSesion: new Date(AHORA + 2 * HORA).toISOString(), plan: 'max', fuente: 'plan' } },
  });
  const CERO = { margenSeguridadPct: 0, margen5hPct: 0, pacing: { histeresisCiclos: 1 } };
  const con = (extra: object = {}) => normalizarConfig({ ...CERO, ...extra });

  it('con 10 y 10 frena; con 0 y 0 la misma tarea sale ya y el modo es normal', () => {
    const frenada = decidir(entrada(79), con({ margenSeguridadPct: 10, margen5hPct: 10 }));
    assert.ok((frenada.decisiones[0]?.lanzarEn ?? 0) > AHORA, JSON.stringify(frenada.decisiones));
    const libre = decidir(entrada(79), con());
    assert.equal(libre.decisiones[0]?.lanzarEn, null);
    assert.equal(libre.agentes['claude']!.modo, 'normal');
    assert.equal(libre.agentes['claude']!.retrasoMin, 0);
    assert.equal(libre.agentes['claude']!.sinFreno, true);
  });
  it('un retraso ya concedido deja de valer al pasar a 0 y 0', () => {
    const antes = decidir(entrada(79), con({ margenSeguridadPct: 10, margen5hPct: 10 }));
    assert.equal(decidir(entrada(79), con(), antes.estado).decisiones[0]?.lanzarEn, null);
  });
  it('sale aunque el coste estimado no quepa, pero no con el plan o la ventana de 5 h agotados', () => {
    assert.equal(decidir(entrada(99.5, 99), con()).decisiones.length, 1);
    assert.equal(decidir(entrada(100), con()).agentes['claude']!.modo, 'bloqueado');
    assert.equal(decidir(entrada(100), con()).decisiones.length, 0);
    const sesion = decidir(entrada(50, 100), con());
    assert.equal(sesion.decisiones.length, 0);
    assert.equal(sesion.diferidas[0]?.hasta, AHORA + 2 * HORA);
  });
  it('siguen mandando el silencio, el tope del agente, la concurrencia y la falta de dato', () => {
    assert.equal(decidir(entrada(20), con({ horario: { silencio: { desde: 12, hasta: 15 } } })).decisiones.length, 0);
    assert.equal(decidir(entrada(60), con({ planes: { claude: { topePct: 50 } } })).decisiones.length, 0);
    assert.equal(decidir(entrada(20), con({ concurrencia: { porAgente: { claude: 0 } } })).decisiones.length, 0);
    assert.equal(decidir({ ...entrada(20), uso: { claude: {} } }, con()).decisiones.length, 0);
  });
  it('una regla que se cumple con otra reserva, o un objetivo de gasto, mantienen el freno', () => {
    const regla = decidir(entrada(79), con({ reservaReglas: [{ nombre: 'Miércoles', cuando: { dias: [3] }, margenPct: 15 }] }));
    assert.equal(regla.agentes['claude']!.regla, 'Miércoles');
    assert.equal(regla.agentes['claude']!.techoPct, 85);
    assert.ok((regla.decisiones[0]?.lanzarEn ?? AHORA + 1) > AHORA);
    assert.equal(decidir(entrada(79), con({ reservaObjetivos: [{ dia: 1, hora: 0, usadoPct: 40 }] })).agentes['claude']!.sinFreno, false);
  });
  it('una regla de 0 y 0 quita el freno solo mientras se cumple, sobre la reserva general', () => {
    const cfg = (dia: number) => normalizarConfig({ pacing: { histeresisCiclos: 1 }, reservaReglas: [{ nombre: 'Libre', cuando: { dias: [dia] }, margenPct: 0, margen5hPct: 0 }] });
    assert.equal(decidir(entrada(79), cfg(3)).decisiones[0]?.lanzarEn, null);
    assert.ok((decidir(entrada(79), cfg(4)).decisiones[0]?.lanzarEn ?? 0) > AHORA);
  });
  it('el último día, una regla con reserva manda sobre la liberación automática', () => {
    const e = { ...entrada(50), uso: { claude: { ...(entrada(50).uso['claude'] as object), reinicio: new Date(AHORA + 5 * HORA).toISOString() } } };
    assert.equal(decidir(e, normalizarConfig(null)).agentes['claude']!.techoPct, 100);
    assert.equal(decidir(e, normalizarConfig({ reservaReglas: [{ nombre: 'Guardar', cuando: { ultimasHoras: 24 }, margenPct: 20 }] })).agentes['claude']!.techoPct, 80);
  });
});
