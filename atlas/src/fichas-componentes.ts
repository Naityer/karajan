import { join } from 'node:path';

import { UMBRALES_AB } from './ab';
import { aislarActivo, equipo } from './aislar-git';
import { UMBRALES_CURADOR } from './curador';
import { MAX_SOBRECOSTE_EFICIENCIA, SKILLS_EFICIENCIA } from './eficiencia';
import { MAX_SOBRECOSTE_METODO, SKILLS_METODO } from './metodo';
import { MAX_SOBRECOSTE_PROMPTS, SKILLS_PROMPTS } from './prompts';
import type { Configuracion } from './heuristica';
import { CONFIG_BASE as CONFIG_DOSIFICADOR_BASE, type ConfigDosificador } from './dosificador-config';
import { rutaLimites, umbralClaude, type Limites } from './limites';
import { CONFIG_POR_DEFECTO as CONFIG_PLANIFICADOR_BASE, type ConfigPlanificador } from './planificador-registro';
import { ESTADOS_ACEPTADA, type Modo } from './modo';
import { PESOS as PESOS_ACIERTO, VENTANA_MS } from './produccion';
import { buscarBinario, PROVEEDORES } from './proveedores';
import type { Perfil } from './reglas';
import type { EstadoRotador } from './rotador';
import { PESOS_SELECTOR } from './skills-seleccion';
import type { ConfigEspecialistas } from './especialistas';
import { UMBRALES_TUTOR, MEZCLA_ENTRADA, elegirTutores, leerCatalogo } from './tutor';
import { UMBRALES_TUTORIA } from './tutoria-nota';
import { carpetaSkillForge } from './skillforge';
import { GRUPO_KARAJAN, MIN_PARES_FUNCIONALIDAD, MUESTRA_MINIMA_GRUPO, TOP_PARES } from './comparador';

/**
 * La ficha de cada componente para la ventana de Atlas dev: qué hace, cómo (entradas → pasos → salidas, con el fichero que
 * implementa cada paso), las reglas que cumple y la configuración con la que corre AHORA. Todo sale del código de `atlas/src/`
 * y de docs/laboratorio/componentes.md; `especificado: false` marca los componentes que aún no tienen código (solo el borrador
 * que los traerá), cuya ficha es corta a propósito.
 */
export type ValorConfig = string | number | boolean | string[];

/** Lo que una ficha puede leer para dar su configuración viva. Solo lectura: nada de aquí escribe. */
export interface ContextoFicha {
  version: string; modo: Modo;
  /** Carpeta de datos efectiva (`task_logs.db`, `modo.json`, perfiles) y la del laboratorio. */
  dirDatos: string; dirLab: string;
  config(): Configuracion;
  /** El perfil POR DEFECTO (el que ejecuta), o null si no se puede leer. */
  perfil(): Perfil | null;
  rotador: { leerEstado(): EstadoRotador };
  limites(): Limites | null;
  /** El dosificador: su configuración viva (sin él, la de fábrica) y, si se sabe, su estado persistido. */
  dosificador?: { config(): ConfigDosificador; estado?(): { ultima: { en: number; decisiones: number; diferidas: number } | null; leases: Record<string, unknown>; estimador: Record<string, unknown>; circuitos: Record<string, { abiertoHasta: number | null }> } | null };
  /** El planificador: su configuración viva (sin él, la de fábrica) y los planes guardados. */
  planificador?: { config(): ConfigPlanificador; planes?(): { actualizado: string; estado: string }[] };
  pasarela: { leer(): Record<string, unknown> };
  biblioteca: { disponible: boolean; ruta: string | null };
  especialistas?(): ConfigEspecialistas;
}

export interface FichaComponente {
  /** false: el componente aún no tiene código; la ficha sale de su borrador. */
  especificado: boolean;
  resumen: string;
  como_funciona: { entradas: string[]; pasos: string[]; salidas: string[] };
  reglas?: string[];
  configuracion(ctx: ContextoFicha): Record<string, ValorConfig>;
}

const N = (nivel: string) => `N${/([1-5])/.exec(nivel)?.[1] ?? '?'}`;
const sinConfig = () => ({});
const borrador = (nombre: string, resumen: string, entradas: string[], salidas: string[]): FichaComponente => ({
  especificado: false, resumen, como_funciona: { entradas, pasos: [`Aún sin código: lo trae el borrador «${nombre}» (docs/laboratorio/componentes.md §7)`], salidas }, configuracion: sinConfig,
});

export const FICHAS: Record<string, FichaComponente> = {
  especialistas: {
    especificado: true, resumen: 'Categoriza por ámbito con un modelo configurable y un paquete de skills; conserva las sugerencias independientes y permite recuperar la asignación original.',
    como_funciona: { entradas: ['Prompt, proveedor resuelto y elección explícita opcional', 'Catálogo local y especialistas.json'], pasos: [
      'Lee configuración validada o respaldo; ante corrupción sin respaldo desactiva el componente (especialistas-config.ts).',
      'Exige al menos dos skills distintas y todo el paquete local o recuperable (especialistas.ts · cobertura).',
      'Selecciona por términos completos; ante empate o falta de cobertura conserva el flujo base (especialistas.ts · elegirEspecialista).',
      'Compone skills manuales, sugerencias y paquete sin duplicados y conserva sus procedencias (especialistas.ts · componerSkills).',
      'El delegador o la cola prepara el paquete con el rotador; si falla conserva modelo y sugerencias originales.',
    ], salidas: ['Especialista, modelo, skills y procedencias, o ausencia de especialista con continuidad del flujo original'] },
    reglas: ['No crea skills ni instala recursos de red.', 'No acredita uso confirmado por preparar una skill.', 'No cambia el proveedor fijado por la persona o las políticas existentes.'],
    configuracion: (ctx) => { const c = ctx.especialistas?.(); return { activo: c?.activo ?? false, automatico: c?.automatico ?? false, agentes: c?.agentes.map((a) => a.id) ?? [] }; },
  },
  // ── Decisión ──
  clasificador: {
    especificado: true,
    resumen: 'Clasifica un prompt sin LLM: detecta dominio e intención por palabras, puntúa seis criterios, pondera la complejidad y de ahí saca el nivel (N1–N5), el modelo lógico, las skills sugeridas, las subtareas y si hace falta revisión humana.',
    como_funciona: {
      entradas: ['Texto del prompt', 'Configuración activa (pesos de criterios, umbrales de nivel, nivel→modelo, política de revisión) de active_config.json'],
      pasos: [
        'Normaliza a minúsculas y cuenta palabras (heuristica.ts · clasificar)',
        'Detecta dominios por palabras clave: security, devops, programming, data, documents, product; «general» si ninguno (heuristica.ts · detectarDominios)',
        'Detecta la intención: diagnose_and_fix, implement_feature, analyze_or_review, transform_or_extract o classify_and_plan (heuristica.ts · detectarIntencion)',
        'Puntúa seis criterios de 0 a 5: ambigüedad, contexto, razonamiento, autonomía, riesgo operativo y dificultad de validación (heuristica.ts · ambiguedad … validacion)',
        'Complejidad = suma ponderada de los criterios con criteria_weights, redondeada a 2 decimales (heuristica.ts · calcularComplejidad)',
        'Nivel por umbrales [1.5, 2.5, 3.5, 4.3] y modelo lógico por level_to_model (heuristica.ts · nivelPara, modeloPara)',
        'Propone skills por dominio (+ repo-analyzer si diagnostica o revisa, + security-review en N5, + ponytail) y reparte 2–4 subtareas según nivel e intención (heuristica.ts · skillsRecomendadas, subtareas)',
        'Decide la revisión humana: nivel ≥ mínimo, riesgo ≥ umbral, dominio sensible o intención crítica (heuristica.ts · requiereRevision)',
      ],
      salidas: ['Clasificacion: task_id, dominios, intención, criterios, complejidad, nivel, modelo recomendado, estrategia, skills, subtareas, requires_human_review, razón y plan de validación'],
    },
    reglas: [
      'Es determinista: el mismo prompt da la misma clasificación (salvo task_id y fecha).',
      'No guarda nada: persistir la tarea es del delegador.',
      'Paridad con el original Python comprobada contra salidas grabadas (tests/paridad.test.ts).',
    ],
    configuracion: (c) => {
      const k = c.config();
      return {
        pesos_criterios: Object.entries(k.criteria_weights).map(([n, p]) => `${n} = ${p}`),
        umbrales_nivel: k.level_thresholds.map((u, i) => `N${i + 1} ≤ ${u}`),
        nivel_a_modelo: Object.entries(k.level_to_model).map(([n, m]) => `${N(n)} → ${m}`),
        dominios_sensibles: k.policy.sensitive_domains,
        intenciones_criticas: k.policy.critical_intents,
        revision_humana_desde_nivel: k.policy.human_review_min_level,
        revision_humana_riesgo_desde: k.policy.operational_risk_review_threshold,
      };
    },
  },
  delegador: {
    especificado: true,
    resumen: 'Elige qué agente (Claude Code, Codex o Qwen) hace cada subtarea con el perfil por defecto —primero sus reglas por dominio, luego sus niveles—, aplica el respaldo y el límite semanal de Claude, y puede ejecutarlo registrándolo todo.',
    como_funciona: {
      entradas: ['Prompt (clasificado por el clasificador y con las skills del selector)', 'Perfil por defecto de routing_layout.json (entidades y reglas)', 'Disponibilidad de los agentes en este equipo', 'Límites del plan (limites-plan.json)'],
      pasos: [
        'Clasifica el prompt y pide las skills al selector, que quedan en la primera subtarea (delegar.ts · planificar)',
        'Por subtarea, si se forzó una entidad la usa; si no, toma la PRIMERA regla activa que case por dominio (o área frontend/backend/oficina del texto), intención y nivel (reglas.ts · elegirRegla)',
        'Sin regla, la primera entidad cuyo nivel incluya el de la subtarea (delegar.ts · asignar)',
        'Si el agente no está disponible, respaldo en orden codex → claude-cli → ollama-qwen (con skills solo codex o claude-cli) (delegar.ts · asignar)',
        'Si Claude pasó su umbral semanal, lo suyo se va a Codex y se anota (delegar.ts · asignar, limites.ts · claudeExcedido)',
        'Delegar: guarda la tarea y las decisiones classify/validate/assign/fallback; una tarea con revisión humana queda bloqueada hasta aprobarla (delegar.ts · delegar)',
        'En segundo plano, por subtarea: espera turno según max_concurrent, trabaja en su worktree si está activo, repone la skill con el rotador y lanza el agente con 15 min de tiempo (delegar.ts · ejecutar)',
        'Registra cada run, cierra la rama git y deja la tarea como completed o failed (delegar.ts · ejecutar)',
      ],
      salidas: ['Plan: una asignación por subtarea (entidad, proveedor, modelo, regla o nivel que decidió, motivo)', 'Con delegar: tarea, decisiones y runs en task_logs.db'],
    },
    reglas: [
      'Cada decisión sale de una regla o de un nivel del perfil y queda explicada en el motivo.',
      'Se ejecuta el perfil por defecto (default_profile_id), no el que se esté editando.',
      'Qwen no recibe skills: si la subtarea las lleva, pasa a Codex o Claude.',
      'Planificar no ejecuta nada ni escribe en el registro.',
    ],
    configuracion: (c) => {
      const p = c.perfil();
      const reglas = p?.rules ?? [];
      return {
        perfil: p ? `${p.name} (${p.id})` : 'sin perfil',
        agentes: (p?.entities ?? []).map((e) => `${e.name || e.id} → ${e.provider ?? 'sin proveedor'}${(e.levels ?? []).length ? ` · ${(e.levels ?? []).map(N).join(' ')}` : ''}${e.max_concurrent ? ` · ${e.max_concurrent} a la vez` : ''}`),
        reglas_activas: reglas.filter((r) => r.enabled !== false).map((r) => `${r.name || r.id} → ${r.entity_id}`),
        reglas_desactivadas: reglas.filter((r) => r.enabled === false).length,
        umbral_claude_semanal: umbralClaude(),
        respaldo: ['codex', 'claude-cli', 'ollama-qwen'],
        tiempo_maximo_min: 15,
        aislar_git: aislarActivo(),
      };
    },
  },
  dosificador: {
    especificado: true,
    resumen: 'Decide cuándo, dónde (equipo) y con qué agente se lanza cada tarea para que el plan de cada agente llegue a su renovación con el margen configurado: lee el % usado y el reinicio de cada ventana, estima el coste de la tarea, reparte el presupuesto a lo largo de la semana con una línea ideal y un controlador P, y no toca a un agente que acaba de topar con su límite.',
    como_funciona: {
      entradas: ['Cola de tareas (prioridad, antigüedad, agente fijo o auto, clasificación, repo) y estado de equipos y agentes, que manda el host', 'Uso de cada agente: % semanal y de 5 h con su reinicio (limites-plan.json de Atlas dev o la sonda de Claude/Codex)', 'dosificador.json (planes, márgenes, pacing, cola, concurrencia…) y dosificador-estado.json (estimador, circuitos, leases, histéresis)'],
      pasos: [
        'Lee la cuota de cada agente con parsers tolerantes (porcentaje o fracción, resets_at en s/ms/ISO, ventana por duración) y marca el dato como ok, caduco o ausente (dosificador-cuota.ts · leerCuota, cuotaDeUso, estadoCuota)',
        'Techo = límite − margen − reserva personal; presupuesto = techo − uso − lo comprometido en vuelo (dosificador.ts · pacing, reservaPersonal)',
        'Línea ideal de gasto hasta el reinicio, ponderada por las horas útiles del horario; error = uso − línea; retraso = clamp(kp·error/tasa) con banda muerta e histéresis normal/frenado/bloqueado (dosificador.ts · pacing, transicionModo)',
        'Estima el coste p80 de la tarea por clase nivel×dominio×agente con EWMA de media y varianza, mezclado con un prior por nivel mientras haya poca muestra (dosificador.ts · estimar, observarClase)',
        'Admisión: el coste cabe en el presupuesto, la ventana de 5 h no pasa de su tope, no es horario de silencio y el cubo de fichas del agente espacia las ráfagas; si no cabe, se difiere con su motivo (dosificador.ts · decidir)',
        'Circuito por agente: al alcanzar un límite se abre hasta resets_at (backoff exponencial con jitter solo si no hay fecha) y no se lanza nada en él (dosificador.ts · registrarLimite, backoffMin)',
        'Colocación: agente fijo, preferido por tipo o el de más presupuesto relativo; equipo con el repo ya preparado y menos carga; prioridad con aging y backfilling (dosificador.ts · decidir)',
        'Guarda el lease de cada decisión (coste en vuelo hasta que la tarea acaba) y aprende de la tarea terminada con /dosificador/observar (dosificador.ts · registrarCoste, servidor.ts · /dosificador/*)',
        'Tope y ritmo por agente: el % semanal de topePct es un techo duro que no se pasa nunca y, por encima de ritmoMaxPctHora (burn rate), se difiere con el motivo «ritmo»; a un equipo dormido (equipos.<id>.dormido) no se le coloca nada (dosificador.ts · pacing, decidir, equipoDormido)',
        'Relevo entre equipos: el destino (el servidor) pregunta si toma una tarea que empezó otro equipo; la política (primero-vivo, auto, preguntar) dice si toca —cuota renovada y origen sin latido, o silencio del origen— y decidir aplica circuito, cuota, tope, ritmo y horario; cada decisión queda en el registro de relevos (dosificador.ts · decidirRelevo, servidor.ts · /dosificador/relevo, /dosificador/decisiones)',
        'Laboratorio · contrato: parsers fieles con fixtures sintéticas, decisión determinista, nada lanzado con el circuito abierto o sin dato (lab/dosificador.lab.ts · contrato)',
        'Laboratorio · replay: semanas sintéticas con picos laborales y costes lognormales; semanas sobre el margen, cuota sin usar, espera p95 y oscilaciones (dosificador-sim.ts · simular, lab/dosificador.lab.ts · replay)',
      ],
      salidas: ['decisiones: tarea, agente, equipo y lanzarEn (null = ya) con su motivo', 'diferidas: tarea, hasta cuándo (o null) y por qué', 'estado: modo (normal|frenado|bloqueado), burn rate, agotamiento proyectado y circuitos'],
    },
    reglas: [
      'Dato de cuota ausente o caduco: no se lanza a ciegas (solo con modoSimulacion).',
      'Con el circuito de un agente abierto no se decide nada para él hasta su resets_at; los agentes son colas independientes: uno ocupado, agotado o caído no bloquea al otro.',
      'Más margen de seguridad nunca acorta el retraso; sin fecha de reinicio el modo es frenado.',
      'El mismo estado y la misma entrada dan la misma decisión: sin reloj ni azar dentro de decidir.',
      'En producción solo decide: no lanza ni cambia nada fuera de su propio estado; cambiar su configuración exige tarea aceptada.',
      'Relevo: nunca sin checkpoint del origen; con «primero vivo» el origen vivo tiene preferencia; tras maxIntentos arranques fallidos se cede.',
      'Su laboratorio es sintético (no lee límites ni registros reales): contrato y replay semanal con Wilson y muestra mínima de 24 agente-semanas.',
    ],
    configuracion: (c) => {
      const d = c.dosificador?.config() ?? CONFIG_DOSIFICADOR_BASE;
      return {
        margen_seguridad_pct: d.margenSeguridadPct, margen_5h_pct: d.margen5hPct, reserva_modo: d.reserva.modo, reserva_fija_pct: d.reserva.fijaPct,
        pacing_modo: d.pacing.modo, kp: d.pacing.kp, banda_muerta_pct: d.pacing.bandaMuertaPct, retraso_max_min: d.pacing.retrasoMaxMin, rafaga_max_pct: d.pacing.maxRafagaPct, histeresis_ciclos: d.pacing.histeresisCiclos,
        aging_por_hora: d.cola.agingPorHora, backfill: d.cola.backfill, concurrencia_por_agente: Object.entries(d.concurrencia.porAgente).map(([a, n]) => `${a}: ${n}`), concurrencia_por_equipo: d.concurrencia.porEquipo,
        percentil_coste: d.estimador.percentil, circuito_umbral_limites: d.circuito.umbralLimites, lease_ttl_min: d.lease.ttlMin, dato_caduca_min: d.sonda.caducidadMin,
        horario_zona: d.horario.zona, horario_silencio: d.horario.silencio ? `${d.horario.silencio.desde}-${d.horario.silencio.hasta}` : 'sin silencio',
        agentes: Object.entries(d.planes).map(([a, p]) => `${a}: ${p.ventanas.map((v) => `${v.nombre} ${v.duracionMin} min`).join(', ')}`), modo_simulacion: d.modoSimulacion,
        topes: Object.entries(d.planes).map(([a, p]) => `${a}: ${p.topePct ?? 'sin tope'} % · ${p.ritmoMaxPctHora ?? 'sin límite'} %/h`),
        equipos_dormidos: Object.entries(d.equipos).map(([e, x]) => `${e}: ${x.dormido ? `${x.dormido.desde}-${x.dormido.hasta}` : 'siempre'}`),
        relevo_politica: d.relevo.politicaDefecto, relevo_silencio_min: d.relevo.tomarSiSilencio ? d.relevo.silencioMin : 'apagado', relevo_gracia_min: d.relevo.graciaMin, relevo_max_intentos: d.relevo.maxIntentos,
      };
    },
  },
  planificador: {
    especificado: true,
    resumen: 'Construye SIEMPRE un plan para la tarea —modo, actores, pasos con entregable y validación, hitos y checker— y, en auto, elige el formato (classic, single-agent, master-slave o co-work) comparando coste, tiempo y riesgo con las métricas disponibles. Solo decide: la cola de Atlas dev ejecuta el plan.',
    como_funciona: {
      entradas: ['Prompt ya clasificado (nivel, dominio, subtareas) y el agente que eligió el delegador', 'Modo base (classic, single-agent, master-slave, co-work, auto) y modificadores (lazy-agent, milestone, checker), con principal y subagentes opcionales', 'Coste esperado (dosificador), acierto por agente (producción) y modo de la cuota'],
      pasos: [
        'Valida la combinación de modos y explica por qué una no es posible (planificador-modos.ts · validarCombinacion)',
        'Elige el agente principal: el pedido, el del delegador o el primero activo y disponible (planificador.ts · planificar)',
        'Auto: arma un plan por formato candidato con el agente elegido (planificador.ts · armar)',
        'Estima de cada candidato el coste (% del plan por nivel de modelo), el tiempo (camino crítico) y el riesgo (1 − acierto), con prior donde falta dato (planificador.ts · estimarPlan)',
        'Auto: puntúa con los pesos configurados (el coste pesa el doble con la cuota frenada) y elige; guarda la comparación, el motivo y la procedencia de los datos',
        'Master-slave y single-agent: sugiere subagentes de la misma familia que el principal, o avisa de que no la hay (planificador.ts · sugerirSubagente)',
        'Milestone: agrupa el trabajo en hitos con objetivo, entregable y validación, con un paso de síntesis entre hitos; co-work añade el jefe frontera bajo demanda con intervenciones de 5 min',
        'Checker: añade al final un paso de revisión con un actor ligero y los criterios errores, bugs y trabajo pendiente',
        'Guarda el plan y, después, los eventos y el resultado del checker que manda Atlas dev; un fallo queda como fallo (planificador-registro.ts · guardarPlan, anotarEvento, guardarChecker)',
        'Laboratorio · contrato: cada modo y combinación válida da un plan coherente y las incompatibles se rechazan (lab/planificador.lab.ts · contrato)',
        'Laboratorio · replay: auto en tareas sintéticas de nivel 1 a 5 con y sin presión de cuota (lab/planificador.lab.ts · replay)',
      ],
      salidas: ['Plan: modo resuelto, actores (agente, nivel, modelo preferido, esfuerzo), pasos con dependencias, hitos, checker y jefe', 'Motivo, alternativas comparadas y avisos', 'Registro por tarea: estado, eventos y hallazgos del checker (planificador-planes.json)'],
    },
    reglas: [
      'Siempre hay plan: una combinación imposible da un plan rechazado, sin pasos y con el motivo, nunca una ejecución a medias.',
      'Los modelos no se fijan: un actor lleva nivel y preferencias, y quien ejecuta las resuelve contra los modelos que de verdad hay disponibles.',
      'Donde falta una métrica observada se usa un prior y el plan lo dice; auto no presenta una estimación como medición.',
      'Un checker que falla no cuenta como revisión limpia: deja el plan bloqueado y el fallo visible.',
      'co-work no se combina con lazy-agent y siempre reúne al menos dos especialistas (el principal y otro); classic no admite subagentes y single-agent solo uno.',
      'Es puro y no ejecuta nada: el mismo contexto da el mismo plan. Su laboratorio es sintético.',
    ],
    configuracion: (c) => {
      const d = c.planificador?.config() ?? CONFIG_PLANIFICADOR_BASE, planes = c.planificador?.planes?.() ?? [];
      return {
        agentes: Object.entries(d.agentes).map(([a, x]) => `${a}: ${x.activo ? 'activo' : 'apagado'} · superior ${x.niveles.superior.join('/') || '—'} · medio ${x.niveles.medio.join('/') || '—'} · bajo ${x.niveles.bajo.join('/') || '—'}`),
        peso_coste: d.pesos.coste, peso_tiempo: d.pesos.tiempo, peso_riesgo: d.pesos.riesgo, coste_por_nivel: Object.entries(d.pesoNivel).map(([n, v]) => `${n}: ${v}`),
        jefe_intervencion_min: d.jefe.intervencionMin, jefe_referencia: d.jefe.referencia, hitos_desde_nivel: d.hitosDesdeNivel, max_subagentes: d.maxSubagentes, planes_guardados: planes.length,
      };
    },
  },
  selector: {
    especificado: true,
    resumen: 'Elige hasta tres skills para un prompt puntuándolas contra las que hay en el equipo: nombre citado, alias, palabras del nombre y de la descripción, con un umbral mínimo.',
    como_funciona: {
      entradas: ['Texto del prompt', 'Skills del equipo: carpetas con SKILL.md instaladas (~/.claude, ~/.codex, ~/.agents) o en el almacén del rotador (nombre y descripción)'],
      pasos: [
        'Descubre las skills y lee su descripción de la cabecera de SKILL.md (skills-seleccion.ts · descubrirSkills)',
        'Si el prompt nombra la skill, 100 puntos (una de nombre genérico, como «atlas», solo si se cita como skill); si no, suma alias (35 + 2 por alias, tope 10), 11 por palabra del nombre y 2 por palabra de la descripción, ×1,5 si es rara en la biblioteca y ×0,5 si es común; las palabras genéricas (atlas, servidor, proyecto…) no suman (skills-seleccion.ts · puntuarSkills)',
        'Descarta las que no llegan al umbral (15 puntos) y las source-command-* sin alias (skills-seleccion.ts · puntuarSkills)',
        'Ordena: repo-analyzer primero, security-review al final, el resto por posición en el prompt y puntos (skills-seleccion.ts · puntuarSkills)',
        'Se queda con las tres de más puntos y las devuelve en ese orden de uso (skills-seleccion.ts · seleccionarSkills)',
      ],
      salidas: ['Lista de nombres de skill (con sus puntos si se pide el detalle)'],
    },
    reglas: [
      'Toda skill instalada debe salir si se nombra en el prompt (lo comprueba el escenario «explicitas»).',
      'Los pesos no se cambian solos: el laboratorio solo propone otros si mejoran el F1 en datos no vistos.',
    ],
    configuracion: () => ({
      peso_explicita: PESOS_SELECTOR.explicita, peso_alias: PESOS_SELECTOR.alias, peso_por_alias: PESOS_SELECTOR.porAlias, tope_alias: PESOS_SELECTOR.topeAlias,
      peso_por_nombre: PESOS_SELECTOR.porNombre, peso_por_descripcion: PESOS_SELECTOR.porDescripcion, umbral: PESOS_SELECTOR.umbral, maximo_skills: 3,
    }),
  },
  rotador: {
    especificado: true,
    resumen: 'Deja instaladas solo las skills que se usan: las demás se MUEVEN a un almacén local (nada se borra) y vuelven al instante cuando una delegación las necesita.',
    como_funciona: {
      entradas: ['Carpetas de skills instaladas y del almacén (~/.karajan/skills-almacen)', 'Último uso de cada skill: skills-uso.json de Atlas dev, ejecuciones de Karajan y reposiciones propias', 'rotador.json (días y skills protegidas)'],
      pasos: [
        'Recoge el último uso de cada skill de las tres fuentes (rotador.ts · ultimosUsos)',
        'Clasifica: núcleo si se usó en 14 días, frecuente en 45, instantánea si se repuso hace ≤ 3 días, inactiva el resto (rotador.ts · nivel)',
        'Plan: retirar las inactivas no protegidas; reponer las del almacén que vuelven a usarse (rotador.ts · plan)',
        'Aplicar mueve carpetas instaladas ⇄ almacén, solo con tarea aceptada en producción (rotador.ts · aplicar, servidor.ts · /skills/rotar)',
        'Antes de ejecutar una subtarea, el delegador pide asegurar la skill: si no está instalada, la repone (rotador.ts · asegurar)',
        'Laboratorio · contrato: días coherentes, protegidas fuera del plan, nada duplicado instalada/almacén y plan idempotente aplicado en una casa ficticia (lab/rotador.lab.ts · contrato)',
        'Laboratorio · historial: reúne los usos por día de Atlas dev y de las ejecuciones de Karajan (rotador.ts · historial) y los reproduce día a día en un sandbox con ahora simulado (lab/rotador.lab.ts · reproducirEnSandbox)',
        'Laboratorio · rejilla: simula (núcleo, frecuente) sobre el mismo historial y propone otros días solo si mejoran fallos o skills instaladas de forma clara (rotador.ts · simularRotacion, lab/rotador.lab.ts · mejoraClara)',
      ],
      salidas: ['Inventario con nivel por skill', 'Plan de rotación (retirar / reponer)', 'Skills instaladas y almacén actualizados al aplicar', 'Informe del laboratorio: fallos, skills instaladas de media y movimientos por configuración'],
    },
    reglas: ['Las protegidas (router, latex-template y las que se añadan) nunca se retiran.', 'Retirar es mover, no borrar.', 'Solo frecuenteDias decide qué se retira; el núcleo y la instantánea son niveles (el laboratorio lo respeta y lo avisa).', 'El laboratorio nunca toca las carpetas reales: reproduce en un directorio temporal y no propone sin ≥ 90 días de historial y ≥ 40 usos.'],
    configuracion: (c) => {
      const e = c.rotador.leerEstado();
      return { dias_nucleo: e.config.nucleoDias, dias_frecuente: e.config.frecuenteDias, dias_instantanea: e.config.instantaneaDias, protegidas: e.config.protegidas, repuestas_recientes: Object.keys(e.repuestas).length };
    },
  },
  tutor: {
    especificado: true,
    resumen: 'Decide qué modelo hace de tutor con datos de cada semana: razonamiento (Artificial Analysis) entre precio mezclado (OpenRouter) de los modelos de Claude Code y Codex. Nada del tutor está escrito a mano.',
    como_funciona: {
      entradas: ['API de Artificial Analysis (ARTIFICIAL_ANALYSIS_API_KEY): índice de inteligencia por modelo', 'API pública de OpenRouter: precio de entrada y salida por modelo', 'tutores.json: el último catálogo bueno', 'Qué proveedores están disponibles y si Claude pasó su umbral semanal'],
      pasos: [
        'Lee las dos fuentes y las une por el nombre normalizado del modelo (tutor.ts · leerArtificialAnalysis, leerOpenRouter, combinar)',
        'Si una fuente falla, o no hay clave, el catálogo anterior NO se toca y el error se devuelve (tutor.ts · actualizarCatalogo)',
        'Por proveedor, descarta los que razonan menos del 75 % del mejor y se queda con el de más razonamiento por dólar mezclado 3:1 (tutor.ts · elegirTutores)',
        'Entre proveedores usables (disponibles y sin pasar su umbral) elige el de mejor valor; desempata por razonamiento y nombre (tutor.ts · elegirTutores)',
        'El servidor repite la actualización cada día y avisa si el tutor cambia (servidor.ts · actualización diaria)',
        'Laboratorio · seleccion: catálogo presente y de ≤ 7 días, elección determinista con el catálogo en cualquier orden y tutor que razona lo exigido (lab/tutor.lab.ts · seleccion)',
      ],
      salidas: ['Tutor vigente (proveedor, modelo, razonamiento, precio, valor)', 'Mejor de cada proveedor', 'tutores.json actualizado', 'Informe del laboratorio'],
    },
    reglas: ['Sin razonamiento medido un modelo no entra: no se adivina.', 'Un tutor barato pero torpe no gana: el filtro de razonamiento va antes que la relación.', 'Los candidatos son solo los que se pueden lanzar por CLI (Claude Code y Codex).', 'El tutor no se cambia a mano: se recalcula.'],
    configuracion: (c) => {
      const cat = leerCatalogo(join(c.dirLab, 'tutores.json'));
      const t = elegirTutores(cat).tutor;
      return { fichero: join(c.dirLab, 'tutores.json'), actualizado: cat?.actualizado ?? 'nunca', modelos: cat?.modelos.length ?? 0, tutor: t ? `${t.proveedor}/${t.modelo}` : 'ninguno', razonamiento_relativo_min: UMBRALES_TUTOR.razonamientoRelativoMin, edad_maxima_dias: UMBRALES_TUTOR.edadMaximaDias, mezcla_entrada_salida: `${MEZCLA_ENTRADA}:1` };
    },
  },
  etiquetas: borrador('Componente etiquetas', 'Pondrá la cabecera «Atlas dev · tarea <id>» y el glosario de etiquetas al agente. Hoy vive en atlas-dev (server/src/tareas/formato.ts).', ['Tarea de Atlas dev'], ['Cabecera y glosario en el prompt del agente']),

  // ── Base ──
  almacen: {
    especificado: true,
    resumen: 'Guarda y lee el registro de tareas, decisiones, runs y revisiones en task_logs.db (SQLite en WAL), con el mismo esquema que el Karajan nativo.',
    como_funciona: {
      entradas: ['Tareas, decisiones y runs que escribe el delegador', 'Revisiones del baúl que envía Atlas dev'],
      pasos: [
        'Crea las tablas vacías si no existen para que un paquete recién instalado responda (almacen.ts · constructor)',
        'Lee tareas, runs y decisiones saltándose las filas dañadas, como Python (almacen.ts · listarTareas, aTarea)',
        'Agrega métricas y rendimiento por agente en SQL (almacen.ts · metricas, rendimientoAgentes)',
        'Aplana tareas con revisiones y decisiones para la analítica (almacen.ts · tareasPlanas)',
        'Escribe tarea, decisiones y runs de una delegación (almacen.ts · guardarTarea, registrarDecision, registrarRun)',
      ],
      salidas: ['Registros de tareas, runs y decisiones', 'Agregados para /metrics y /agents/performance'],
    },
    reglas: ['Comparte el fichero con el Karajan nativo cuando existe (SQLite en WAL admite los dos procesos).', 'Los redondeos y fechas replican a Python (redondeo.ts, paridad.test.ts).', 'Su laboratorio comprueba la integridad del registro real en solo lectura y la ida y vuelta en un task_logs.db temporal.'],
    configuracion: (c) => ({ fichero: join(c.dirDatos, 'task_logs.db') }),
  },
  biblioteca: {
    especificado: true,
    resumen: 'Da la ficha de una skill (descripción, estrellas, repo, grupo de la taxonomía) leyendo resources.db en solo lectura, y busca en ella por texto.',
    como_funciona: {
      entradas: ['Nombre de la skill o texto de búsqueda', 'resources.db del Karajan nativo (ATLAS_KARAJAN_RESOURCES o <datos nativos>/resources.db)'],
      pasos: [
        'Abre resources.db en solo lectura; sin el fichero, la biblioteca figura como no disponible (biblioteca.ts · constructor)',
        'fichaDe: busca por slug, nombre o «…--nombre», prefiriendo la skill sobre la capacidad (biblioteca.ts · fichaDe)',
        'Marca las estrellas como heredadas si la skill es hija de una colección (biblioteca.ts · ficha)',
        'buscar: FTS5 por relevancia y, si no hay, LIKE sobre nombre y resumen (biblioteca.ts · buscar)',
      ],
      salidas: ['FichaRecurso: nombre, tipo, descripción, estrellas (y si son heredadas), repo, grupo y capacidades'],
    },
    reglas: ['Nunca escribe: la refrescan la ingesta y el refresco del Karajan nativo.', 'Las estrellas heredadas no dicen nada de la skill en concreto.'],
    configuracion: (c) => ({ disponible: c.biblioteca.disponible, fichero: c.biblioteca.ruta ?? 'sin resources.db' }),
  },
  modo: {
    especificado: true,
    resumen: 'Bloquea cualquier cambio de configuración sin una tarea aceptada de Atlas dev: en producción responde 423 y deja el cambio pedido como borrador.',
    como_funciona: {
      entradas: ['Petición de mutación (cabecera x-karajan-tarea o cuerpo.tarea)', '<datos>/modo.json', 'Estado de esa tarea en Atlas dev'],
      pasos: [
        'Lee el modo de modo.json; sin fichero o ilegible, producción (modo.ts · leerModo)',
        'En desarrollo deja pasar (modo.ts · Guardian.exigir)',
        'En producción busca el id de tarea en la cabecera o en el cuerpo (modo.ts · tareaDe)',
        'Si la tarea está encolada o ejecutando, deja pasar; si no, abre un borrador con la petición y responde 423 (modo.ts · exigir)',
      ],
      salidas: ['Paso libre con la tarea que lo autoriza, o error 423 con el borrador abierto'],
    },
    reglas: ['El modo NO se cambia por API: solo editando modo.json.', 'Clasificar, planificar, delegar, el feedback y el laboratorio siguen libres.'],
    configuracion: (c) => ({ modo: c.modo, fichero: join(c.dirDatos, 'modo.json'), tareas_que_autorizan: [...ESTADOS_ACEPTADA] }),
  },
  pasarela: {
    especificado: true,
    resumen: 'Convierte los hallazgos medios y altos en tareas BORRADOR de Atlas dev, sin duplicar lo ya abierto ni reabrir lo que la persona descartó.',
    como_funciona: {
      entradas: ['Hallazgo (clave, severidad, título, evidencia, propuesta, criterios) de un laboratorio o del guardián de modo', 'borradores.json'],
      pasos: [
        'Los hallazgos baja se quedan en el informe (pasarela-borradores.ts · proponer)',
        'Busca la clave «<componente>:<clave>» en borradores.json (pasarela-borradores.ts · proponer)',
        'Si la tarea sigue en borrador y cambió, la actualiza; si no cambió, no hace nada (pasarela-borradores.ts · proponer)',
        'Si fue descartada no la reabre; si ya se aceptó no la toca; si no existe, crea un borrador nuevo (pasarela-borradores.ts · proponer)',
        'El borrador lleva Evidencia, Propuesta, Criterios y «Origen: karajan:<componente>:<clave>» (pasarela-borradores.ts · especificacion)',
      ],
      salidas: ['Tarea borrador en la cola de Atlas dev', 'Registro clave → tarea en borradores.json'],
    },
    reglas: ['Es la única salida de Karajan en producción para proponer un cambio.', 'Idempotente por clave.'],
    configuracion: (c) => ({ severidades_con_borrador: ['alta', 'media'], borradores_registrados: Object.keys(c.pasarela.leer()).length, registro: join(c.dirLab, 'borradores.json') }),
  },
  laboratorio: {
    especificado: true,
    resumen: 'Es el motor que ejecuta los laboratorios de cada componente sobre tareas anonimizadas, guarda sus resultados en laboratorio.db y propone los hallazgos por la pasarela.',
    como_funciona: {
      entradas: ['Laboratorio del componente (escenarios contrato, replay o feedback)', 'Tareas de Atlas dev anonimizadas (hash con sal local; el prompt solo en memoria)', 'Calibraciones humanas (sí/no de «Preparando»)'],
      pasos: [
        'Anonimiza las tareas: hash con sal local, sin título, repo ni hoja, y sin las propuestas del propio Karajan (laboratorio.ts · anonimizar)',
        'Ejecuta cada escenario midiendo el tiempo y capturando el error (laboratorio.ts · ejecutarLaboratorio)',
        'Guarda muestra, suficiencia, métricas, hallazgos y detalle en lab_ejecuciones (laboratorio.ts · RegistroLab.guardar)',
        'Propone por la pasarela los hallazgos alta y media (laboratorio.ts · ejecutarLaboratorio)',
      ],
      salidas: ['Informe por escenario', 'Historial en laboratorio.db', 'Borradores en Atlas dev'],
    },
    reglas: ['No muta producción: los escenarios reciben el contexto en solo lectura.', 'Con muestra insuficiente da métricas pero no saca hallazgos.', 'Los resultados van a laboratorio.db, separada de task_logs.db.'],
    configuracion: (c) => ({ base_de_datos: join(c.dirLab, 'laboratorio.db'), proponer_por_defecto: true }),
  },

  // ── Ejecución ──
  proveedores: {
    especificado: true,
    resumen: 'Lanza el CLI del agente elegido (Claude Code, Codex o Qwen por Ollama) con el modelo que corresponde al nivel y devuelve su salida, el error y la latencia.',
    como_funciona: {
      entradas: ['Proveedor y modelo elegidos por el delegador', 'Instrucción (prompt + subtarea + skills preparadas)', 'Carpeta de trabajo y tiempo máximo'],
      pasos: [
        'Comprueba la disponibilidad: el binario en el PATH y, para Qwen, que Ollama responda y tenga el modelo (proveedores.ts · disponibilidad)',
        'Traduce el nivel lógico al modelo del proveedor (proveedores.ts · modeloPara)',
        'Lanza el CLI con sus argumentos y la instrucción, con tiempo máximo (proveedores.ts · ejecutarProveedor)',
        'Si falla, resume el motivo (proveedores.ts · motivoFallo)',
      ],
      salidas: ['Salida del agente, error si lo hubo, latencia y modelo usado'],
    },
    reglas: ['Qwen no admite skills.', 'Los proveedores solo se ejecutan desde la delegación real, nunca desde el laboratorio.', 'Su laboratorio busca los binarios sin ejecutarlos y mide la tasa de fallo por proveedor (Wilson, ≥ 10 runs) sobre los runs registrados.'],
    configuracion: () => ({
      proveedores: PROVEEDORES.map((p) => `${p.nombre} (${p.binario}${p.gratis ? ', gratis' : ''})`),
      binarios_en_path: PROVEEDORES.filter((p) => buscarBinario(p.binario) !== null).map((p) => p.nombre),
      modelos: PROVEEDORES.map((p) => `${p.nombre}: ${[...new Set(Object.values(p.modelos))].join(', ')}`),
    }),
  },
  limites: {
    especificado: true,
    resumen: 'Dice si Claude ha pasado su umbral de uso semanal; si es así, el delegador manda lo suyo a Codex.',
    como_funciona: {
      entradas: ['limites-plan.json (lo escribe Atlas dev leyendo las CLIs)', 'KARAJAN_LIMITE_CLAUDE (50 % por defecto)'],
      pasos: [
        'Lee el fichero y descarta el dato si tiene más de dos horas (limites.ts · leerLimites)',
        'Compara el % semanal de Claude con el umbral (limites.ts · claudeExcedido)',
        'El umbral sale de KARAJAN_LIMITE_CLAUDE y, si no es un número, vale 50 (limites.ts · umbralClaude)',
        'Solo se pasa del umbral si el % semanal es ESTRICTAMENTE mayor; sin dato reciente no se limita (limites.ts · claudeExcedido)',
      ],
      salidas: ['El % semanal si supera el umbral, o null'],
    },
    reglas: ['Sin dato reciente no se limita nada.', 'Su laboratorio lee el fichero sin tocarlo: existe, es fresco, el umbral está en (0, 100] y «excedido» es estrictamente «% semanal > umbral».'],
    configuracion: (c) => {
      const l = c.limites();
      return { umbral_claude_semanal: umbralClaude(), edad_maxima_horas: 2, fichero: rutaLimites(), dato_reciente: l !== null, ...(l?.claude?.semanal !== undefined && l.claude.semanal !== null ? { claude_semanal: l.claude.semanal } : {}) };
    },
  },
  aislamiento: {
    especificado: true,
    resumen: 'Hace trabajar cada tarea en su propio worktree y rama agente/<id>; main solo cambia con la integración nocturna.',
    como_funciona: {
      entradas: ['Carpeta de trabajo de la tarea', 'Id de la tarea', 'KARAJAN_AISLAR_GIT=1'],
      pasos: [
        'Localiza el repo y excluye /.trabajo/ de su seguimiento (aislar-git.ts · aislar)',
        'Crea <repo>/.trabajo/<id> con la rama agente/<id> desde origin/main (o HEAD sin remoto) (aislar-git.ts · aislar)',
        'El agente trabaja ahí; al acabar se commitea con los trailers Equipo y Karajan-Tarea y se sube la rama (aislar-git.ts · cerrar)',
        'Se quita el worktree y la rama se queda (aislar-git.ts · cerrar)',
      ],
      salidas: ['Rama agente/<id> con el trabajo', 'Decisiones git:* en el registro'],
    },
    reglas: ['main no se toca nunca.', 'Fuera de un repo git no aísla nada.', 'Su laboratorio recorre el ciclo completo en un repo git temporal y, en solo lectura, avisa de worktrees sin carpeta y ramas del agente ya integradas.'],
    configuracion: () => ({ activo: aislarActivo(), equipo: equipo(), rama: 'agente/<id de la tarea>', carpeta: '<repo>/.trabajo/<id>' }),
  },

  // ── Observación ──
  analitica: {
    especificado: true,
    resumen: 'Cuenta las skills recomendadas, preparadas y usadas, sin deducir un uso de una recomendación.',
    como_funciona: {
      entradas: ['Tareas y runs del registro', 'Skills revisadas por la persona', 'Catálogo de skills conocidas', 'Ventana en días (30 por defecto)'],
      pasos: [
        'Por tarea reúne las skills recomendadas por la clasificación o por una subtarea (analitica.ts · construirAnaliticaSkills)',
        'Separa las preparadas y las usadas confirmadas en la ejecución, con las revisadas a mano mandando (analitica.ts · construirAnaliticaSkills)',
        'Agrega por skill: ejecuciones, éxitos, fallos, latencia, coste, agentes y última vez (analitica.ts · construirAnaliticaSkills)',
        'Resume el periodo: skills del catálogo, activas, sin uso, tasa de éxito y cobertura de asignación; y arma la línea de tiempo (analitica.ts · construirAnaliticaSkills)',
      ],
      salidas: ['Analítica por skill servida en /analytics/skills'],
    },
    reglas: ['Recomendada no es usada: solo cuenta como uso lo confirmado.', 'Port fiel de skill_analytics.py (tests/paridad.test.ts).', 'Su laboratorio comprueba en solo lectura que usadas ≤ preparadas y que los totales cuadran con el almacén.'],
    configuracion: () => ({ dias_por_defecto: 30 }),
  },
  produccion: {
    especificado: true,
    resumen: 'Mide cómo va Karajan en producción: acierto, re-trabajo, flujo, eficiencia por agente, matriz de skills y la lista de «qué mejorar».',
    como_funciona: {
      entradas: ['Tareas aplanadas del registro (runs, decisiones, revisiones)', 'Catálogo de skills', 'Perfil por defecto (para filtrar agentes)'],
      pasos: [
        'Acierto por tarea = media ponderada de re-trabajo, completada, validación y revisión (produccion.ts · calcularAcierto)',
        'Re-trabajo: una tarea posterior en 24 h cita el prompt, vuelve sobre los mismos ficheros o pide corregir lo mismo (produccion.ts · motivoRetrabajo)',
        'Calcula flujo, eficiencia por agente y matriz de skills (produccion.ts · flujo, eficiencia, matrizSkills)',
        'Genera sugerencias y la salud del registro: agentes que fallan, revisiones pendientes, agentes sin niveles… (produccion.ts · sugerencias, salud)',
      ],
      salidas: ['KPI (tareas, acierto, re-trabajo), flujo, eficiencia, matriz y sugerencias en /analytics/*'],
    },
    reglas: ['Port de produccion.py con paridad comprobada contra salidas grabadas.', 'El re-trabajo mira el siguiente prompt aunque sea de otro agente o fuera del periodo.', 'Su laboratorio contrasta acierto y re-trabajo con el estado final y la revisión de la persona en Atlas dev (Wilson, ≥ 30 tareas).'],
    configuracion: () => ({ peso_retrabajo: PESOS_ACIERTO['retrabajo']!, peso_completada: PESOS_ACIERTO['completada']!, peso_validacion: PESOS_ACIERTO['validacion']!, peso_revision: PESOS_ACIERTO['revision']!, ventana_retrabajo_horas: VENTANA_MS / 3_600_000, dias_por_defecto: 0 }),
  },

  // ── Interfaz ──
  tutoria: {
    especificado: true,
    resumen: 'Pone nota al agente local: rehace tareas que ya se integraron bien, con la misma instrucción y skills de producción, con un tutor que lo desbloquea sin darle la solución y que compara el resultado con el commit registrado como correcto.',
    como_funciona: {
      entradas: ['Tareas completadas de Atlas dev con su prompt', 'El commit con el trailer «Karajan-Tarea: <id>» ya en main (la referencia)', 'El plan del delegador para ese prompt (nivel, dominio, skills)', 'El alumno (KARAJAN_ALUMNO, por defecto ollama-qwen) y el tutor vigente', 'Las skills que la skill skillforge-lab dejó activas y validadas con modelos reales para ese alumno (skillforge.ts · leerSkillsForjadas)'],
      pasos: [
        'Elige tareas completadas, no examinadas ya con este alumno, y busca su referencia en los repos del Workspace (tutoria.ts · buscarReferencia)',
        'Crea un worktree temporal desnudo en el estado justo anterior a la integración (tutoria.ts · examinar)',
        'Lanza al alumno con la MISMA instrucción de producción (delegar.ts · construirInstruccion); sin las skills que pedía, es un obstáculo, como en producción',
        'Si falla (permisos, comando, skill, tiempo), el tutor lo desbloquea SIN ver la referencia: una pista o instalar la skill que faltaba; el filtro rechaza código y líneas de la solución (tutoria.ts · promptTutor; tutoria-nota.ts · filtrarPista)',
        'Con hasta 3 ayudas, el alumno reintenta; al final el tutor, esta vez con la referencia, da cumple, equivalencia y regresiones (tutoria.ts · promptEvaluador)',
        'Nota = 70 % veredicto + 30 % solape de ficheros, menos 10 % por ayuda (tutoria-nota.ts · calificar)',
        'Agrega por nivel y por dominio×nivel, con IC95 de Wilson sobre aprobar (≥ 70) y calcula el nivel máximo delegable (tutoria-nota.ts · calificacion)',
        'Si hay skills forjadas para el dominio de la tarea, la repite con ellas en el prompt del alumno y empareja las dos notas (skillforge.ts · efectoForjadas)',
        'Borra el worktree: sin ramas, commits ni cambios en el repo (tutoria.ts · examinar)',
      ],
      salidas: ['Nota porcentual del alumno', 'Mapa de qué niveles y dominios se le pueden delegar', 'Obstáculos más repetidos', 'Borrador «delegar hasta N<k>» cuando hay muestra', 'Brechas anónimas por dominio y nivel para skillforge-lab (kj tutoria brechas)', 'Efecto emparejado de cada skill forjada en tareas reales, y borradores «forjar» o «instalar»'],
    },
    reglas: ['El tutor que desbloquea nunca ve la referencia ni da código; quien la ve es el evaluador, que no habla con el alumno.', 'Sin veredicto del tutor la nota queda sin calificar, no en 0.', 'Los exámenes cuestan tokens: solo corren con KARAJAN_TUTORIA_EXAMENES=1 y con máximo por ejecución.', 'Solo propone: delegarle algo al alumno lo decide la persona.', 'Con un alumno que solo contesta texto (ollama run) se juzga la respuesta, no cambios en ficheros.', 'La nota del alumno es la de los exámenes SIN skills forjadas: un examen con skill mide la skill, no al alumno.', 'Una skill forjada solo entra en el prompt del alumno dentro del sandbox; no se instala, y al tutor que desbloquea nunca se le da. Que pase la validación de SkillForge no basta: se propone instalarla solo si mejora ≥ 5 puntos de media en ≥ 5 tareas reales sin empeorar más del 20 %.', 'A SkillForge solo salen agregados anónimos (dominio, nivel, nota, obstáculos): nunca prompts, ids de tarea ni commits.'],
    configuracion: () => ({ alumno: process.env['KARAJAN_ALUMNO'] || 'ollama-qwen', autorizado: process.env['KARAJAN_TUTORIA_EXAMENES'] === '1', maximo_por_ejecucion: Number(process.env['KARAJAN_TUTORIA_MAX']) || 3, skillforge: carpetaSkillForge() ?? 'no encontrado (KARAJAN_SKILLFORGE_DIR)', mejora_forjada: UMBRALES_TUTORIA.mejoraForjada, max_ayudas: UMBRALES_TUTORIA.maxAyudas, penalizacion_ayuda: UMBRALES_TUTORIA.penalizacionAyuda, aprobado: UMBRALES_TUTORIA.aprobado, muestra_segmento: UMBRALES_TUTORIA.muestraSegmento }),
  },
  api: {
    especificado: true,
    resumen: 'Expone Karajan a Atlas dev: las rutas del paquete, con las formas de respuesta de la API de Karajan, más las del laboratorio y esta arquitectura.',
    como_funciona: {
      entradas: ['Peticiones de Atlas dev reenviadas desde /paquetes/karajan/api/* (sin ese prefijo)'],
      pasos: [
        'registrar() abre el registro, los perfiles, el rotador, el delegador y el laboratorio con la carpeta de datos (servidor.ts · registrar)',
        'Lecturas: /health, /metrics, /tasks, /analytics/*, /skills/rotacion, /providers, /laboratorio/* (servidor.ts)',
        'Mutaciones de configuración pasan por el guardián de modo (servidor.ts · guardian.exigir)',
        '/laboratorio/ejecutar mide y propone; /delegate-task ejecuta de verdad (servidor.ts)',
      ],
      salidas: ['JSON con las formas de la API de Karajan'],
    },
    reglas: ['Lo que no está portado responde 501.', 'Las lecturas no escriben.'],
    configuracion: (c) => ({ version: c.version, prefijo: '/paquetes/karajan/api', modo: c.modo }),
  },
  cli: {
    especificado: true,
    resumen: 'Maneja Karajan desde la terminal (kj): componentes, laboratorios, gráficas de texto, propuestas y modo.',
    como_funciona: {
      entradas: ['Argumentos de kj', 'KARAJAN_API o ATLAS_DEV_API, y ATLAS_DEV_TOKEN'],
      pasos: ['Pide a la API del paquete lo que corresponde al comando (cli.ts · pedir)', 'Pinta tablas, barras y sparklines, o el JSON tal cual con --json (cli.ts · ejecutar)'],
      salidas: ['Texto en terminal o JSON'],
    },
    reglas: ['Sin dependencias.'],
    configuracion: () => ({ api: process.env['KARAJAN_API'] ?? `${(process.env['ATLAS_DEV_API'] ?? 'http://127.0.0.1:4100').replace(/\/$/, '')}/paquetes/karajan/api` }),
  },

  // ── Modificadores (aún sin código) ──
  curador: {
    especificado: true,
    resumen: 'Propone qué skills del equipo sobran con cuatro reglas inequívocas y evidencia comprobable. Solo propone: no borra, no mueve ni desinstala; cada propuesta sale como borrador de Atlas dev.',
    como_funciona: {
      entradas: ['Skills del equipo (instaladas y almacén, con su descripción)', 'Fichas de la biblioteca (estrellas, si son heredadas, grupo)', 'Último uso (rotador, skills-uso.json de Atlas dev, ejecuciones y revisiones) y recomendaciones del selector en el registro', 'Skills protegidas del rotador'],
      pasos: [
        'Descarta las protegidas y comprueba que el registro abarca la ventana de días sin uso (curador.ts · curar)',
        'sin-uso-ni-recomendacion: ni usada ni recomendada en la ventana, con registro suficiente → retirar (curador.ts · curar)',
        'duplicada: instalada y también en el almacén del mismo destino → revisar (curador.ts · curar)',
        'sin-descripcion: SKILL.md sin description → revisar (curador.ts · curar)',
        'superada-por-grupo: estrellas PROPIAS bajo el mínimo y otra instalada del mismo grupo, usada y con ≥ 10× estrellas propias → retirar (curador.ts · curar)',
        'Cada propuesta se convierte en un hallazgo con clave <regla>:<skill>, idempotente en la pasarela (curador.ts · aHallazgo, servidor.ts · /laboratorio/curador/proponer)',
      ],
      salidas: ['Propuestas {skill, regla, evidencia, accion}', 'Borradores en Atlas dev al pedirlo (POST /laboratorio/curador/proponer, kj curador --proponer)'],
    },
    reglas: ['Las protegidas del rotador (incluidas las del router) nunca se proponen.', 'Las estrellas heredadas de una colección nunca cuentan como evidencia.', 'Determinista: la misma entrada da las mismas propuestas.', 'Solo propone: retirar es del rotador y en producción todo cambio va como borrador.'],
    configuracion: () => ({ dias_sin_uso: UMBRALES_CURADOR.diasSinUso, estrellas_minimas: UMBRALES_CURADOR.estrellasMinimas, factor_estrellas: UMBRALES_CURADOR.factorEstrellas }),
  },
  comparador: {
    especificado: true,
    resumen: 'Compara cada skill del equipo, y a Karajan, con las mejores de su grupo de la taxonomía usando SOLO estrellas propias: su posición (percentil), los mejores pares y las funcionalidades que ofrecen y no tiene. Detecta en los pares pruebas de ejecución real con feedback humano (evals, benchmarks, A/B, preferencia…) que los laboratorios de Karajan no tienen.',
    como_funciona: {
      entradas: ['Nombre de una skill del equipo o «karajan»', 'Fichas de la biblioteca: estrellas propias, grupo, etiquetas, capacidades y casos de uso', 'Componentes y tipos de escenario de Karajan (componentes.ts)'],
      pasos: [
        'Busca la ficha y su grupo; sin ficha, sin grupo o sin estrellas propias figura «sin dato» y no se puntúa (comparador.ts · comparar)',
        'Reúne los recursos del grupo con estrellas propias, de más a menos (comparador.ts · paresConDato)',
        `Con menos de ${MUESTRA_MINIMA_GRUPO} recursos con estrellas propias el grupo es «corto»: no hay percentil ni funcionalidades (comparador.ts · comparar)`,
        'Calcula posición y percentil frente al grupo (comparador.ts · comparar)',
        `Lista las palabras clave declaradas por ≥ ${MIN_PARES_FUNCIONALIDAD} de los ${TOP_PARES} mejores pares que la skill no ofrece (comparador.ts · funcionalidadesQueFaltan)`,
        'Karajan se compara con «Orquestación y contexto» usando las palabras clave de sus componentes (comparador.ts · compararKarajan, CLAVES_KARAJAN)',
        'Busca en los pares evals, benchmarks, A/B, feedback humano, preferencia y regresión de prompts, y descarta lo que Karajan ya cubre con sus escenarios replay/feedback (comparador.ts · pruebasEnGrupos, pruebasCubiertas)',
      ],
      salidas: ['Comparación por skill (estado, percentil, mejores pares, funcionalidades que faltan)', 'Hallazgos del laboratorio: una prueba a añadir por cada práctica que declaran los pares y Karajan no tiene, como borrador'],
    },
    reglas: ['Nunca usa estrellas heredadas de la colección que recoge a la skill.', 'Una funcionalidad es una palabra clave declarada en la ficha, no una inferencia ni una lectura del código.', 'Solo lee la biblioteca: no escribe ni cambia nada.'],
    configuracion: (c) => ({ disponible: c.biblioteca.disponible, muestra_minima_grupo: MUESTRA_MINIMA_GRUPO, pares_top: TOP_PARES, grupo_karajan: GRUPO_KARAJAN }),
  },
  eficiencia: {
    especificado: true,
    resumen: 'Modificador ponytail (mínimo código suficiente): añade a la instrucción que se delega un bloque con el criterio de la solución mínima y segura. Desactivado en producción y aún sin conectar al delegador.',
    como_funciona: {
      entradas: ['Instrucción que se delega', 'Modo (producción | desarrollo)', 'Nivel e intención de la tarea (del clasificador)'],
      pasos: [
        'Decide si aplica: solo en desarrollo, niveles 1 a 3 y intención de implementar o corregir (eficiencia.ts · aplica)',
        'Si no aplica, o la instrucción ya lleva la marca, la devuelve intacta (eficiencia.ts · aplicar)',
        'Si aplica, añade al final la marca y el bloque de eficiencia, sin tocar el texto original (eficiencia.ts · aplicar)',
        'El laboratorio comprueba el contrato y compara tareas con y sin ponytail en su hoja (lab/eficiencia.lab.ts · laboratorioModificador en ab.ts)',
      ],
      salidas: ['Instrucción modificada (en desarrollo) o la misma (en producción)'],
    },
    reglas: [
      'En producción devuelve la instrucción intacta; no está conectado a delegar.ts. El enlace eficiencia → delegador sigue «previsto» hasta que un borrador lo conecte solo en desarrollo.',
      'Idempotente, conserva el texto original y añade como máximo el sobrecoste acotado.',
      'El A/B es observacional, no aleatorizado: solo concluye con ambos brazos ≥ 20 tareas y los IC95 de Wilson sin solaparse; un hallazgo propone activar o retirar como borrador, nunca lo aplica.',
    ],
    configuracion: (c) => ({ activo: c.modo === 'desarrollo', skills_brazo_a: SKILLS_EFICIENCIA, sobrecoste_max_caracteres: MAX_SOBRECOSTE_EFICIENCIA, niveles: 'N1–N3', muestra_minima_por_brazo: UMBRALES_AB.muestraMinima }),
  },
  metodo: {
    especificado: true,
    resumen: 'Modificador de método (superpowers): añade a la instrucción un bloque de plan, TDD, ejecución en la rama o worktree de la tarea y verificación. Desactivado en producción y aún sin conectar al delegador.',
    como_funciona: {
      entradas: ['Instrucción que se delega', 'Modo (producción | desarrollo)', 'Nivel e intención de la tarea (del clasificador)'],
      pasos: [
        'Decide si aplica: solo en desarrollo, niveles 3 a 5 y intención de implementar o corregir (metodo.ts · aplica)',
        'Si no aplica, o la instrucción ya lleva la marca, la devuelve intacta (metodo.ts · aplicar)',
        'Si aplica, añade al final la marca y el bloque de método, sin tocar el texto original (metodo.ts · aplicar)',
        'El laboratorio comprueba el contrato y compara tareas con y sin las skills de superpowers en su hoja (lab/metodo.lab.ts · laboratorioModificador en ab.ts)',
      ],
      salidas: ['Instrucción modificada (en desarrollo) o la misma (en producción)'],
    },
    reglas: [
      'En producción devuelve la instrucción intacta; no está conectado a delegar.ts. El enlace metodo → delegador sigue «previsto» hasta que un borrador lo conecte solo en desarrollo.',
      'Idempotente, conserva el texto original y añade como máximo el sobrecoste acotado.',
      'El A/B es observacional, no aleatorizado: solo concluye con ambos brazos ≥ 20 tareas y los IC95 de Wilson sin solaparse; un hallazgo propone activar o retirar como borrador, nunca lo aplica.',
    ],
    configuracion: (c) => ({ activo: c.modo === 'desarrollo', skills_brazo_a: SKILLS_METODO, sobrecoste_max_caracteres: MAX_SOBRECOSTE_METODO, niveles: 'N3–N5', muestra_minima_por_brazo: UMBRALES_AB.muestraMinima }),
  },
  prompts: {
    especificado: true,
    resumen: 'Modificador de prompts (karpathy-skills, dspy, promptfoo): añade a la instrucción criterios de éxito comprobables y la petición de explicitar suposiciones. Desactivado en producción y aún sin conectar al delegador.',
    como_funciona: {
      entradas: ['Instrucción que se delega', 'Modo (producción | desarrollo)', 'Nivel de la tarea (del clasificador)'],
      pasos: [
        'Decide si aplica: solo en desarrollo y a partir del nivel 2 (prompts.ts · aplica)',
        'Si no aplica, o la instrucción ya lleva la marca, la devuelve intacta (prompts.ts · aplicar)',
        'Si aplica, añade al final la marca y el bloque de criterios, sin tocar el texto original (prompts.ts · aplicar)',
        'El laboratorio comprueba el contrato y compara tareas con y sin karpathy-skills, dspy o promptfoo en su hoja (lab/prompts.lab.ts · laboratorioModificador en ab.ts)',
      ],
      salidas: ['Instrucción modificada (en desarrollo) o la misma (en producción)'],
    },
    reglas: [
      'En producción devuelve la instrucción intacta; no está conectado a delegar.ts. El enlace prompts → delegador sigue «previsto» hasta que un borrador lo conecte solo en desarrollo.',
      'Idempotente, conserva el texto original y añade como máximo el sobrecoste acotado.',
      'El A/B es observacional, no aleatorizado: solo concluye con ambos brazos ≥ 20 tareas y los IC95 de Wilson sin solaparse; un hallazgo propone activar o retirar como borrador, nunca lo aplica.',
    ],
    configuracion: (c) => ({ activo: c.modo === 'desarrollo', skills_brazo_a: SKILLS_PROMPTS, sobrecoste_max_caracteres: MAX_SOBRECOSTE_PROMPTS, niveles: 'N2–N5', muestra_minima_por_brazo: UMBRALES_AB.muestraMinima }),
  },
};

export const ficha = (id: string): FichaComponente | null => FICHAS[id] ?? null;
