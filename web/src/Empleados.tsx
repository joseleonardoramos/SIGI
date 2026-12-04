import { useEffect, useState, type CSSProperties } from 'react'
import { supabase, mensajeError, leerTodo, fechaLocal } from './supabase'
import { Formulario, agruparPor, type Fila } from './Catalogo'
import { MODULOS } from './modulos'
import { tasaVigenteUSD } from './comun'
import { costos, SIN } from './costos'
import { Cabecera, Indicadores, Mensajes, RIESGO, botonAcento, botonBorde, control, h2, monto, pastilla, tarjeta, tenue, type Empresa } from './diseno'

// Empleados y licencias (diseño «Empleados y licencias»): costo mensual en RD$ por empleado, departamento y área.
// Los empleados y las licencias de Microsoft 365 pueden llegar solos (función «sincronizar») o cargarse a mano.

type Persona = Fila & {
  empresa_id: string; nombre: string; cargo: string | null; correo: string | null; usuario_ad: string | null; telefono: string | null
  jefe: string | null; oficina: string | null; ad_id: string | null; departamento_ad: string | null; departamento_id: string | null; area_id: string | null
}
type Producto = Fila & { nombre: string; suite: string | null; sku: string | null; contratadas: number; asignadas: number; precio_unitario: number | null; moneda: string; unidad: string }
type Asignacion = Fila & { persona_id: string; producto_id: string; origen: string; desde: string }
type Linea = Fila & { numero: string; persona_id: string | null; departamento_id: string; area_id: string; costo_mensual: number }
type Nombre = { id: string; nombre: string; area_id?: string }
type Sinc = { fuente: string; ocurrido_en: string; resumen: Record<string, unknown> | null; error: string | null }
type Evento = { id: number; tabla: string; accion: string; antes: Record<string, unknown> | null; despues: Record<string, unknown> | null; ocurrido_en: string }

const VISTAS = [['area', 'Por área y departamento'], ['suite', 'Por suite'], ['cambios', 'Cambios recibidos']] as const
const OK: [string, string] = ['#E7F5EF', '#075B3F']
const APAGADA: [string, string] = ['#EEF1F4', '#3E4A58']
const fila: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '8px 0', borderTop: '1px solid var(--pista)' }
const CAMPOS_PERSONA: Record<string, string> = { nombre: 'nombre', cargo: 'cargo', correo: 'correo', telefono: 'teléfono', jefe: 'jefe', oficina: 'oficina', departamento_ad: 'departamento en AD', activo: 'activo' }
const hace = (f: string) => (Date.now() - Date.parse(f)) / 36e5 // horas
const fechaHora = (f: string) => new Date(f).toLocaleString('es-DO', { dateStyle: 'medium', timeStyle: 'short' })

export default function Empleados({ empresas, empresa, setEmpresa, esAdmin, ir }: {
  empresas: Empresa[]
  empresa: string
  setEmpresa: (id: string) => void
  esAdmin: boolean
  ir: (vista: string) => void
}) {
  const [personas, setPersonas] = useState<Persona[]>([])
  const [productos, setProductos] = useState<Producto[]>([])
  const [asignaciones, setAsignaciones] = useState<Asignacion[]>([])
  const [lineas, setLineas] = useState<Linea[]>([])
  const [areas, setAreas] = useState<Nombre[]>([])
  const [deptos, setDeptos] = useState<Nombre[]>([])
  const [sincs, setSincs] = useState<Sinc[]>([])
  const [encendidas, setEncendidas] = useState({ sincroniza_empleados: false, sincroniza_licencias: false })
  const [usd, setUsd] = useState<number | null>(null)
  const [cambios, setCambios] = useState<Evento[]>([])
  const [historial, setHistorial] = useState<Evento[]>([])
  const [vista, setVista] = useState<(typeof VISTAS)[number][0]>('area')
  const [abiertos, setAbiertos] = useState<Set<string>>(new Set())
  const [elegido, setElegido] = useState<string | null>(null)
  const [editando, setEditando] = useState(false)
  const [asignar, setAsignar] = useState('')
  const [opciones, setOpciones] = useState({ soloMostrar: false, permitirBajas: false })
  const [ocupado, setOcupado] = useState(false)
  const [muestra, setMuestra] = useState<unknown>(null)
  const [msg, setMsg] = useState('')
  const [error, setError] = useState('')

  async function cargar() {
    const de = <T,>(tabla: string, columnas: string, soloActivos = true) => leerTodo<T>((d, h) => {
      let q = supabase.from(tabla).select(columnas).eq('empresa_id', empresa)
      if (soloActivos) q = q.eq('activo', true)
      return q.order('id').range(d, h)
    })
    const [p, pr, a, l, ar, dp, s, e, t] = await Promise.all([
      de<Persona>('personas', '*', false), de<Producto>('productos_software', '*'), de<Asignacion>('asignaciones_licencia', '*'),
      de<Linea>('lineas_flota', 'id, activo, numero, persona_id, departamento_id, area_id, costo_mensual, estado'),
      de<Nombre>('areas', 'id, nombre'), de<Nombre>('departamentos', 'id, nombre, area_id'),
      supabase.from('sincronizaciones').select('fuente, ocurrido_en, resumen, error').eq('empresa_id', empresa).order('ocurrido_en', { ascending: false }).limit(50),
      supabase.from('empresas').select('sincroniza_empleados, sincroniza_licencias').eq('id', empresa).maybeSingle(),
      tasaVigenteUSD(fechaLocal()),
    ])
    const fallo = p.error ?? pr.error ?? a.error ?? l.error ?? ar.error ?? dp.error ?? s.error ?? e.error ?? t.error
    if (fallo) { setError(await mensajeError(fallo)); return }
    setPersonas(p.data); setProductos(pr.data); setAsignaciones(a.data)
    setLineas(l.data.filter((x) => (x as Linea & { estado: string }).estado !== 'Cancelada'))
    setAreas(ar.data); setDeptos(dp.data); setSincs((s.data ?? []) as Sinc[]); setUsd(t.tasa?.tasa ?? null)
    if (e.data) setEncendidas(e.data)
    // Cambios recibidos: la bitácora sin usuario (= la sincronización) desde la primera corrida.
    const primera = await supabase.from('sincronizaciones').select('ocurrido_en').eq('empresa_id', empresa).order('ocurrido_en').limit(1).maybeSingle()
    if (!primera.data) { setCambios([]); return }
    const b = await supabase.from('bitacora').select('id, tabla, accion, antes, despues, ocurrido_en').eq('empresa_id', empresa)
      .in('tabla', ['personas', 'asignaciones_licencia']).is('usuario_id', null).gte('ocurrido_en', primera.data.ocurrido_en)
      .order('ocurrido_en', { ascending: false }).limit(100)
    setCambios((b.data ?? []) as Evento[])
  }
  useEffect(() => { setElegido(null); setMuestra(null); cargar() }, [empresa]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setEditando(false); setAsignar('')
    if (!elegido) { setHistorial([]); return }
    supabase.from('bitacora').select('id, tabla, accion, antes, despues, ocurrido_en').eq('empresa_id', empresa)
      .or(`registro_id.eq.${elegido},despues->>persona_id.eq.${elegido}`).order('ocurrido_en', { ascending: false }).limit(30)
      .then(({ data }) => setHistorial((data ?? []) as Evento[]))
  }, [elegido, asignaciones]) // eslint-disable-line react-hooks/exhaustive-deps

  const emp = empresas.find((e) => e.id === empresa)
  const nombre = (lista: Nombre[], id: string | null) => (id ? lista.find((x) => x.id === id)?.nombre ?? '' : '')
  const producto = (id: string) => productos.find((x) => x.id === id)
  const persona = (id: string) => personas.find((x) => x.id === id)
  const c = costos({ personas, productos, asignaciones, lineas, usd })
  const rd = (v: number) => `RD$ ${monto(v)}`
  const activas = personas.filter((p) => p.activo)

  // Para revisar.
  const ultima = (fuente: string) => sincs.find((s) => s.fuente === fuente && !s.resumen?.apagada)
  const detenidas = [['Empleados', encendidas.sincroniza_empleados], ['Licencias', encendidas.sincroniza_licencias]]
    .filter(([f, on]) => on && (!ultima(f as string) || hace(ultima(f as string)!.ocurrido_en) > 3 || ultima(f as string)!.error)).map(([f]) => f as string)
  const conM365 = new Set(asignaciones.filter((a) => a.origen === 'M365').map((a) => a.persona_id))
  const bajasConLicencia = personas.filter((p) => !p.activo && conM365.has(p.id))
  const sinPrecio = productos.filter((p) => p.precio_unitario == null)
  const sinDepto = activas.filter((p) => !p.departamento_id)
  const porEnlazar = (ultima('Empleados')?.resumen?.por_enlazar as string[] | undefined) ?? []
  const revisar: [string, string][] = [
    ...detenidas.map((f): [string, string] => [`Sincronización de ${f.toLowerCase()} detenida`, ultima(f)?.error ?? 'Sin corridas en las últimas 3 horas. Revise la función y el secreto de Microsoft 365.']),
    ...bajasConLicencia.map((p): [string, string] => [`${p.nombre}: dado de baja pero con licencia en Microsoft 365`, 'Quite la licencia en Microsoft 365 para dejar de pagarla.']),
    ...sinPrecio.map((p): [string, string] => [`${p.nombre}: falta precio`, 'Póngalo en Software para que cuente en los costos.']),
    ...sinDepto.map((p): [string, string] => [`${p.nombre}: sin departamento`, p.departamento_ad ? `AD dice «${p.departamento_ad}», que no está o está en dos áreas.` : 'Asígnelo desde su ficha.']),
    ...porEnlazar.map((n): [string, string] => [`${n}: por enlazar a mano`, 'Hay más de una persona con ese nombre; la sincronización no eligió ninguna.']),
  ]

  const kpis = [
    { label: 'Empleados activos', value: String(activas.length), sub: `${activas.filter((p) => p.ad_id).length} desde AD · ${activas.filter((p) => !p.ad_id).length} a mano` },
    { label: 'Costo mensual', value: rd(c.total), sub: `Licencias y flota${productos.some((p) => p.moneda === 'US$') && !usd ? ' · sin tasa US$' : ''}`, color: 'var(--primario)' },
    { label: 'Sin asignar', value: rd(c.sinAsignar), sub: 'Licencias contratadas que nadie usa', color: 'var(--riesgo)' },
    { label: 'Para revisar', value: String(revisar.length), sub: revisar.length ? 'Ver la lista' : 'Todo en orden', color: revisar.length ? 'var(--riesgo)' : 'var(--ahorro-tinta)' },
  ]

  async function sincronizar() {
    setOcupado(true); setError(''); setMsg(''); setMuestra(null)
    const { data, error } = await supabase.functions.invoke('sincronizar', { body: { empresa, ...opciones } })
    setOcupado(false)
    if (error) { setError(await mensajeError(error)); return }
    if (opciones.soloMostrar) setMuestra(data)
    else { setMsg('Sincronización terminada; el resultado queda en las tarjetas de arriba.'); cargar() }
  }
  async function guardar(cambio: PromiseLike<{ error: unknown }>, ok: string) {
    setError('')
    const { error } = await cambio
    if (error) setError(await mensajeError(error))
    else { setMsg(ok); cargar() }
  }
  function quitar(a: Asignacion) {
    const motivo = window.prompt('Motivo para quitar la licencia (queda en el historial):')
    if (motivo?.trim()) guardar(supabase.from('asignaciones_licencia').update({ activo: false, baja_motivo: motivo.trim() }).eq('id', a.id), 'Licencia quitada; queda en el historial.')
  }
  const alternar = (k: string) => setAbiertos((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })

  // Qué cambió en un evento de la bitácora, en palabras.
  function describir(e: Evento): string {
    const d = e.despues ?? {}
    if (e.tabla === 'asignaciones_licencia') {
      const quien = `${producto(String(d.producto_id))?.nombre ?? 'Licencia'} · ${persona(String(d.persona_id))?.nombre ?? ''}`
      return e.accion === 'INSERT' ? `Licencia asignada: ${quien}` : d.activo === false && e.antes?.activo ? `Licencia quitada: ${quien} (${d.baja_motivo ?? ''})` : `Licencia actualizada: ${quien} (${d.origen})`
    }
    if (e.accion === 'INSERT') return `Alta: ${d.nombre}`
    const cambiados = Object.keys(CAMPOS_PERSONA).filter((k) => JSON.stringify(e.antes?.[k]) !== JSON.stringify(d[k]))
      .map((k) => `${CAMPOS_PERSONA[k]}: ${e.antes?.[k] ?? '—'} → ${d[k] ?? '—'}`)
    if (JSON.stringify(e.antes?.departamento_id) !== JSON.stringify(d.departamento_id)) cambiados.push(`departamento: ${nombre(deptos, e.antes?.departamento_id as string) || '—'} → ${nombre(deptos, d.departamento_id as string) || '—'}`)
    return `${d.nombre}: ${cambiados.join(' · ') || 'enlazada con AD'}`
  }

  const sel = elegido ? persona(elegido) : undefined
  const delElegido = asignaciones.filter((a) => a.persona_id === elegido)
  const asignables = productos.filter((p) => (!p.sku || !encendidas.sincroniza_licencias) && !delElegido.some((a) => a.producto_id === p.id))
  const filaPersona = (p: Persona) => {
    const v = c.porPersona.get(p.id) ?? { licencias: 0, flota: 0 }
    return (
      <div key={p.id} style={{ ...fila, paddingLeft: 32 }}>
        <button className="enlace" aria-pressed={elegido === p.id} onClick={() => setElegido(p.id)} style={{ fontWeight: 600, fontSize: 14, flex: '1 1 200px', textAlign: 'left' }}>{p.nombre}</button>
        <span style={{ ...tenue, flex: '1 1 160px' }}>{p.cargo}</span>
        <span className="mono" style={{ fontSize: 13 }}>Licencias {rd(v.licencias)} · Flota {rd(v.flota)}</span>
      </div>
    )
  }

  return (
    <div data-tema={emp?.tema ?? 'catador'} style={{ display: 'flex', flexDirection: 'column', gap: 24, color: 'var(--tinta)' }}>
      <Cabecera modulo="Empleados y licencias" titulo="Empleados y licencias" empresas={empresas} co={empresa} elegir={setEmpresa} ir={ir} consolidado={false}
        subtitulo={`Costo mensual en RD$ por empleado, departamento y área: licencias de software y líneas de flota${usd ? ` · US$ a ${usd.toFixed(2)}` : ''}`} />
      <Mensajes msg={msg} error={error} />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
        {(['Empleados', 'Licencias'] as const).map((f) => {
          const on = f === 'Empleados' ? encendidas.sincroniza_empleados : encendidas.sincroniza_licencias
          const u = ultima(f)
          return (
            <section key={f} aria-label={`Fuente ${f}`} style={{ ...tarjeta, flex: '1 1 300px', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <b>{f} desde Microsoft 365</b>
                <span style={pastilla(on ? OK : APAGADA)}>{on ? 'Encendida' : 'Apagada'}</span>
              </div>
              <span style={tenue}>{!on ? 'Se cargan a mano. Se enciende en Administración → Empresas.'
                : !u ? 'Todavía no ha corrido.'
                  : u.error ? `Última: ${fechaHora(u.ocurrido_en)} · Error: ${u.error}`
                    : `Última: ${fechaHora(u.ocurrido_en)} · ${Object.entries(u.resumen ?? {}).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k.replace('_', ' ')} ${v}`).join(' · ')}`}</span>
            </section>
          )
        })}
        {esAdmin && (
          <section aria-label="Sincronizar ahora" style={{ ...tarjeta, flex: '1 1 300px', gap: 8 }}>
            <button style={botonAcento} disabled={ocupado} onClick={sincronizar}>{ocupado ? 'Sincronizando…' : 'Sincronizar ahora'}</button>
            <label className="casilla" style={{ fontSize: 13 }}><input type="checkbox" checked={opciones.soloMostrar} onChange={(e) => setOpciones({ ...opciones, soloMostrar: e.target.checked })} /> Solo mostrar (no cambia nada)</label>
            <label className="casilla" style={{ fontSize: 13 }}><input type="checkbox" checked={opciones.permitirBajas} onChange={(e) => setOpciones({ ...opciones, permitirBajas: e.target.checked })} /> Permitir bajas masivas</label>
          </section>
        )}
      </div>
      {muestra != null && (
        <details open style={tarjeta}>
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Lo que se enviaría (no se aplicó nada)</summary>
          <pre className="mono" style={{ fontSize: 12, maxHeight: 400, overflow: 'auto', margin: 0 }}>{JSON.stringify(muestra, null, 2)}</pre>
        </details>
      )}

      <Indicadores etiqueta="Indicadores de empleados" kpis={kpis} />

      {revisar.length > 0 && (
        <section aria-labelledby="h-rev" style={{ ...tarjeta, gap: 4 }}>
          <h2 id="h-rev" style={h2}>Para revisar</h2>
          {revisar.map(([t, d], i) => <div key={i} style={fila}><b style={{ flex: '1 1 260px', color: RIESGO[1] }}>{t}</b><span style={tenue}>{d}</span></div>)}
        </section>
      )}

      {sel && (
        <section aria-labelledby="h-emp" style={tarjeta}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <h2 id="h-emp" style={h2}>{sel.nombre}{!sel.activo && ` · Baja: ${sel.baja_motivo ?? ''}`}</h2>
              <span style={tenue}>{[sel.cargo, nombre(areas, sel.area_id), nombre(deptos, sel.departamento_id) || 'Sin departamento', sel.correo, sel.telefono, sel.jefe && `Jefe: ${sel.jefe}`, sel.oficina, sel.ad_id ? 'Desde AD' : 'Cargado a mano'].filter(Boolean).join(' · ')}</span>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {sel.activo && !editando && <button style={botonBorde} onClick={() => setEditando(true)}>Editar área y departamento</button>}
              <button style={botonBorde} onClick={() => setElegido(null)}>Cerrar</button>
            </div>
          </div>
          {editando && <Formulario key={sel.id} m={MODULOS.personas} empresa={empresa} fila={sel} titulo={`Editar ${sel.nombre}`}
            onGuardado={(t) => { setEditando(false); setMsg(t); cargar() }} onCancelar={() => setEditando(false)} />}
          <b style={{ fontSize: 14 }}>Licencias</b>
          {delElegido.map((a) => {
            const pr = producto(a.producto_id)
            const fija = a.origen === 'M365' && encendidas.sincroniza_licencias
            return (
              <div key={a.id} style={fila}>
                <span style={{ flex: '1 1 220px' }}>{pr?.nombre}{pr?.suite && <span style={tenue}> · {pr.suite}</span>}</span>
                <span style={tenue}>{a.origen === 'M365' ? 'Microsoft 365' : 'Asignada en SIGI'} · desde {a.desde}</span>
                <span className="mono" style={{ fontSize: 13 }}>{pr?.precio_unitario == null ? 'Falta precio' : `${pr.moneda} ${pr.precio_unitario} / mes`}</span>
                {esAdmin && !fija && <button className="secundario" onClick={() => quitar(a)}>Quitar</button>}
                {fija && <span style={{ fontSize: 12, color: 'var(--tenue)' }}>Se quita en Microsoft 365</span>}
              </div>
            )
          })}
          {delElegido.length === 0 && <span style={tenue}>Sin licencias.</span>}
          {sel.activo && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <select aria-label="Licencia para asignar" value={asignar} onChange={(e) => setAsignar(e.target.value)} style={{ ...control, minWidth: 260 }}>
                <option value="">Elegir licencia…</option>
                {asignables.map((p) => <option key={p.id} value={p.id}>{p.suite ? `${p.suite} · ` : ''}{p.nombre}</option>)}
              </select>
              <button style={botonBorde} disabled={!asignar} onClick={() => guardar(supabase.from('asignaciones_licencia').insert({ empresa_id: empresa, persona_id: sel.id, producto_id: asignar }), 'Licencia asignada.')}>Asignar</button>
            </div>
          )}
          <b style={{ fontSize: 14 }}>Líneas de flota</b>
          {lineas.filter((l) => l.persona_id === sel.id).map((l) => <div key={l.id} style={fila}><span className="mono">{l.numero}</span><span className="mono" style={{ fontSize: 13 }}>{rd(Number(l.costo_mensual))} / mes</span></div>)}
          {!lineas.some((l) => l.persona_id === sel.id) && <span style={tenue}>Sin líneas. Se asignan desde Flotas.</span>}
          <b style={{ fontSize: 14 }}>Historial</b>
          {historial.map((e) => <div key={e.id} style={{ ...fila, fontSize: 13 }}><span className="mono" style={{ color: 'var(--tenue)', minWidth: 150 }}>{fechaHora(e.ocurrido_en)}</span><span>{describir(e)}</span></div>)}
        </section>
      )}

      <section aria-labelledby="h-vista" style={tarjeta}>
        <div role="tablist" aria-label="Vistas" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {VISTAS.map(([k, t]) => <button key={k} role="tab" aria-selected={vista === k} onClick={() => setVista(k)}
            style={{ ...botonBorde, background: vista === k ? 'var(--boton-activo)' : '#FFFFFF', color: vista === k ? '#FFFFFF' : 'var(--tinta)' }}>{t}</button>)}
        </div>
        <h2 id="h-vista" className="oculto">{VISTAS.find(([k]) => k === vista)?.[1]}</h2>

        {vista === 'area' && <>
          {[...c.porArea.entries()].sort(([, a], [, b]) => b - a).map(([areaId, total]) => {
            const delArea = [...c.porDepartamento.entries()].filter(([d]) => d !== SIN && deptos.find((x) => x.id === d)?.area_id === areaId).sort(([, a], [, b]) => b - a)
            const k = `a:${areaId}`
            return (
              <div key={k}>
                <button aria-expanded={abiertos.has(k)} onClick={() => alternar(k)} style={{ ...fila, width: '100%', border: 'none', background: 'none', color: 'var(--tinta)', fontSize: 15, fontWeight: 600 }}>
                  <span style={{ flex: 1, textAlign: 'left' }}>{abiertos.has(k) ? '▾' : '▸'} {nombre(areas, areaId) || 'Sin área'}</span>
                  <span className="mono">{rd(total)} / mes</span>
                </button>
                {abiertos.has(k) && delArea.map(([d, v]) => {
                  const kd = `d:${d}`
                  const gente = activas.filter((p) => p.departamento_id === d)
                  return (
                    <div key={kd}>
                      <button aria-expanded={abiertos.has(kd)} onClick={() => alternar(kd)} style={{ ...fila, width: '100%', paddingLeft: 16, border: 'none', background: 'none', color: 'var(--tinta)', fontSize: 14, fontWeight: 400 }}>
                        <span style={{ flex: 1, textAlign: 'left' }}>{abiertos.has(kd) ? '▾' : '▸'} {nombre(deptos, d)} <span style={tenue}>· {gente.length} empleados</span></span>
                        <span className="mono">{rd(v)}</span>
                      </button>
                      {abiertos.has(kd) && gente.map(filaPersona)}
                    </div>
                  )
                })}
              </div>
            )
          })}
          <b style={{ fontSize: 14, marginTop: 8 }}>Aparte, para que todo cuadre con lo que se paga</b>
          {([
            ['Sin departamento', c.porDepartamento.get(SIN) ?? 0, 's:sin'],
            ['Empleados dados de baja con licencia', c.bajasConLicencia, ''],
            ['Licencias contratadas sin asignar', c.sinAsignar, ''],
            ['Asignadas sin persona en SIGI (cuentas que no son empleados o cantidades cargadas a mano)', c.sinPersona, ''],
          ] as [string, number, string][]).map(([t, v, k]) => (
            <div key={t}>
              <div style={fila}>
                {k ? <button className="enlace" aria-expanded={abiertos.has(k)} onClick={() => alternar(k)} style={{ flex: 1, textAlign: 'left', fontSize: 14 }}>{abiertos.has(k) ? '▾' : '▸'} {t}</button> : <span style={{ flex: 1 }}>{t}</span>}
                <span className="mono">{rd(v)}</span>
              </div>
              {k && abiertos.has(k) && sinDepto.map(filaPersona)}
            </div>
          ))}
          {personas.length === 0 && <span style={tenue}>Todavía no hay empleados. Agréguelos en Personal y ausencias o encienda la sincronización en Empresas.</span>}
        </>}

        {vista === 'suite' && agruparPor(productos, (p) => p.suite ?? 'Sin suite').map(([suite, ps]) => (
          <div key={suite}>
            <b style={{ display: 'block', padding: '10px 0 4px' }}>{suite}</b>
            {ps.map((p) => (
              <div key={p.id} style={fila}>
                <span style={{ flex: '1 1 220px' }}>{p.nombre}{p.sku && <span className="mono" style={tenue}> · {p.sku.slice(0, 8)}</span>}</span>
                <span className="mono" style={{ fontSize: 13 }}>{p.asignadas} de {p.contratadas} asignadas</span>
                <span className="mono" style={{ fontSize: 13, color: p.precio_unitario == null ? RIESGO[1] : undefined }}>{p.precio_unitario == null ? 'Falta precio' : `${rd(Number(p.contratadas) * (p.moneda === 'US$' ? (usd ?? 0) : 1) * Number(p.precio_unitario))} / mes`}</span>
              </div>
            ))}
          </div>
        ))}

        {vista === 'cambios' && <>
          {cambios.map((e) => <div key={e.id} style={{ ...fila, fontSize: 13 }}><span className="mono" style={{ color: 'var(--tenue)', minWidth: 150 }}>{fechaHora(e.ocurrido_en)}</span><span>{describir(e)}</span></div>)}
          {cambios.length === 0 && <span style={tenue}>Sin cambios recibidos de AD ni de Microsoft 365.</span>}
        </>}
      </section>
    </div>
  )
}
