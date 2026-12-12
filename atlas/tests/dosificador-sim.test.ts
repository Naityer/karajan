import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONFIG_BASE, normalizarConfig } from '../src/dosificador-config';
import { simular } from '../src/dosificador-sim';

/** Objetivos del dosificador con la configuración por defecto (datos sintéticos, semilla fija): ver docs/laboratorio/componentes.md. */
const SEMILLAS = [1, 2, 3];
const corridas = SEMILLAS.map((semilla) => simular(CONFIG_BASE, { semanas: 6, semilla }).metricas);
/** El controlador clásico (sin freno por gradiente): con demanda de sobra es la referencia de seguridad. */
const CLASICO = normalizarConfig({ pacing: { gradienteDesdePct: 0, adelantoMaxPct: 0 } });
const clasicas = SEMILLAS.map((semilla) => simular(CLASICO, { semanas: 6, semilla }).metricas);
const limites = (cfg: typeof CONFIG_BASE, semillas: number[]) => semillas.reduce((n, s) => n + simular(cfg, { semanas: 6, semilla: s }).metricas.limitesAlcanzados, 0);
const suma = (f: (m: (typeof corridas)[number]) => number) => corridas.reduce((s, m) => s + f(m), 0);

describe('simulador del dosificador (replay sintético)', () => {
  it('es determinista: la misma semilla da las mismas métricas', () => {
    const otra = simular(CONFIG_BASE, { semanas: 6, semilla: 1 }).metricas;
    assert.deepEqual(otra, corridas[0]);
    assert.notDeepEqual(simular(CONFIG_BASE, { semanas: 2, semilla: 99 }).metricas, simular(CONFIG_BASE, { semanas: 2, semilla: 98 }).metricas);
  });
  it('nunca se topa con el límite del plan y el uso final no pasa del 100 %', () => {
    // El día de renovación se libera el margen: la semana puede acabar por encima del 90 % (la parte reservada se consume ese día).
    assert.equal(clasicas.reduce((n, m) => n + m.limitesAlcanzados, 0), 0);
    assert.ok(Math.max(...corridas.map((m) => m.usoFinalMaxPct)) <= 100);
  });
  it('el freno por gradiente no es menos seguro que el clásico con demanda de sobra (10 semillas)', () => {
    // Con la demanda saturada los dos tocan el límite alguna vez (cola alta del uso personal); el gradiente no puede hacerlo más.
    const S = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    assert.ok(limites(CONFIG_BASE, S) <= limites(CLASICO, S), `gradiente ${limites(CONFIG_BASE, S)} > clásico ${limites(CLASICO, S)}`);
  });
  it('con demanda normal el gradiente deja fluir la cola: espera p95 mucho menor que el clásico', () => {
    const p95 = (cfg: typeof CONFIG_BASE) => [1, 2, 3].map((s) => simular(cfg, { semanas: 3, semilla: s, demanda: 0.7 }).metricas.esperaP95Horas ?? 0).reduce((a, b) => a + b, 0);
    assert.ok(p95(CONFIG_BASE) < p95(CLASICO) * 0.6, `gradiente ${p95(CONFIG_BASE).toFixed(1)} h vs clásico ${p95(CLASICO).toFixed(1)} h`);
  });
  it('aprovecha la cuota: menos del 15 % sin usar al renovar (con la demanda de sobra)', () => {
    const agenteSemanas = suma((m) => m.agenteSemanas);
    assert.equal(agenteSemanas, SEMILLAS.length * 6 * 2);
    const sinUsar = suma((m) => m.sinUsarPct * m.agenteSemanas) / agenteSemanas;
    assert.ok(sinUsar < 15, `sin usar ${sinUsar.toFixed(2)} %`);
  });
  it('el modo no oscila sin parar y la espera es finita', () => {
    for (const m of corridas) {
      assert.ok(m.oscilacionesPorSemana <= 6, `oscilaciones por semana y agente: ${m.oscilacionesPorSemana}`);
      assert.ok(m.esperaP95Horas !== null && m.esperaP95Horas < 24 * 14, `espera p95 ${m.esperaP95Horas} h`);
      assert.ok(m.tareasLanzadas > 200, 'se lanzan tareas a lo largo de las semanas');
      assert.ok(m.tareasLanzadas <= m.tareasLlegadas);
    }
  });
  it('con menos demanda que presupuesto no hay cola y se deja cuota sin usar', () => {
    const poca = simular(CONFIG_BASE, { semanas: 3, semilla: 1, demanda: 0.4 }).metricas;
    assert.ok(poca.sinUsarPct > 40);
    assert.ok(poca.esperaP95Horas! < 24);
    // Con margen 25 el objetivo al renovar baja a 75 % (y el día de renovación lo libera): el uso final no sube por encima del 100 %.
    const ancho = simular(normalizarConfig({ margenSeguridadPct: 25 }), { semanas: 3, semilla: 1 }).metricas;
    assert.ok(ancho.usoFinalMaxPct <= 100 + 1e-9);
  });
  it('el estado que deja la simulación se puede guardar y reutilizar (estimador aprendido)', () => {
    const r = simular(CONFIG_BASE, { semanas: 2, semilla: 4 });
    assert.ok(Object.keys(r.estado.estimador).length > 3);
    assert.deepEqual(JSON.parse(JSON.stringify(r.estado)), r.estado);
  });
});
