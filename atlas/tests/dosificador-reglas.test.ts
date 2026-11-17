import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONFIG_BASE, normalizarConfig } from '../src/dosificador-config';
import { DIA, HORA, cumpleCondicion, lineaObjetivoPct, margenesEfectivos, pacing } from '../src/dosificador';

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
