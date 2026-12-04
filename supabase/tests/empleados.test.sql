-- Sincronización de empleados y licencias con Microsoft 365 (pgTAP). Las funciones corren como en el servidor,
-- con el rol de servicio: altas, enlace sin duplicar, departamento, bajas, protección, interruptores y licencias.
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

insert into empresas (id, codigo, nombre, inicio_ejercicio_mes, sincroniza_empleados, sincroniza_licencias) values
  ('00000000-0000-0000-0000-00000000000a', 'A', 'Empresa A', 1, true, true),
  ('00000000-0000-0000-0000-00000000000b', 'B', 'Empresa B', 1, false, false);
insert into areas (id, empresa_id, nombre) values
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000000a', 'Operaciones'),
  ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-00000000000a', 'Finanzas');
insert into departamentos (id, empresa_id, area_id, nombre) values
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a1', 'Compras'),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'Compras'),
  ('00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'Contabilidad'),
  ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'Tesorería');
-- Persona creada a mano antes de encender la sincronización.
insert into personas (id, empresa_id, nombre) values ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-00000000000a', 'Luis Pérez');

-- Desde la pantalla nadie llama a las funciones.
set local role authenticated;
select throws_ok($$ select sincronizar_empleados('00000000-0000-0000-0000-00000000000a', '[]') $$, '42501', null,
  'Un usuario de la pantalla no puede ejecutar la sincronización');
reset role;
set local role service_role;

-- Primera corrida.
select sincronizar_empleados('00000000-0000-0000-0000-00000000000a', '[
  {"ad_id":"a1","nombre":"Ana Gómez","correo":"ana@a.do","cargo":"Analista","departamento":"Contabilidad","activo":true},
  {"ad_id":"a2","nombre":"Luis Pérez","correo":"luis@a.do","departamento":"Compras","activo":true},
  {"ad_id":"a3","nombre":"Marta Díaz","departamento":"Contabilidad","activo":false},
  {"ad_id":"a4","nombre":"Pedro Ruiz","departamento":"Contabilidad","activo":true}]');
select is((select count(*)::int from personas where empresa_id = '00000000-0000-0000-0000-00000000000a'), 3,
  'Crea a los nuevos y no crea a quien ya llega deshabilitado');
select is((select ad_id from personas where id = '00000000-0000-0000-0000-0000000000f1'), 'a2',
  'La persona creada a mano se enlaza por nombre y no se duplica');
select is((select (departamento_id, area_id)::text from personas where ad_id = 'a1'),
  '(00000000-0000-0000-0000-0000000000d3,00000000-0000-0000-0000-0000000000a2)', 'El departamento de AD pone también su área');
select is((select departamento_id from personas where ad_id = 'a2'), null, 'Un departamento con el mismo nombre en dos áreas queda vacío');

-- Un departamento editado en SIGI se conserva mientras no cambie en AD; si cambia en AD, manda AD.
reset role;
update personas set departamento_id = '00000000-0000-0000-0000-0000000000d4' where ad_id = 'a1';
set local role service_role;
select sincronizar_empleados('00000000-0000-0000-0000-00000000000a', '[
  {"ad_id":"a1","nombre":"Ana Gómez","correo":"ana@a.do","cargo":"Analista","departamento":"Contabilidad","activo":true},
  {"ad_id":"a2","nombre":"Luis Pérez","correo":"luis@a.do","departamento":"Compras","activo":true},
  {"ad_id":"a4","nombre":"Pedro Ruiz","departamento":"Tesorería","telefono":"809-555-0101","activo":true}]');
select is((select departamento_id from personas where ad_id = 'a1'), '00000000-0000-0000-0000-0000000000d4'::uuid, 'Se conserva el departamento editado en SIGI');
select is((select (departamento_id, telefono)::text from personas where ad_id = 'a4'),
  '(00000000-0000-0000-0000-0000000000d4,809-555-0101)', 'Lo que cambia en AD llega a SIGI');

-- Licencias a mano: AuthPoint se cuenta solo; el antivirus existente conserva su cantidad cargada a mano.
reset role;
insert into productos_software (id, empresa_id, nombre, tipo, unidad, contratadas, asignadas, precio_unitario, periodicidad, inicio, renovacion, por_usuario) values
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-00000000000a', 'AuthPoint', 'SaaS', 'Usuario', 10, 0, 3, 'Mensual', '2026-01-01', 'Automática', true),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-00000000000a', 'Antivirus', 'Licencia', 'Usuario', 150, 120, 2, 'Anual', '2026-01-01', 'Manual', false);
insert into asignaciones_licencia (empresa_id, persona_id, producto_id)
select '00000000-0000-0000-0000-00000000000a', id, p from personas, unnest(array['00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000e2']::uuid[]) p
where ad_id = 'a1';
select is((select array_agg(asignadas order by nombre)::text from productos_software where sku is null), '{120,1}',
  'AuthPoint cuenta sus asignaciones; el antivirus con «asignadas» a mano no cambia');

-- Licencias de Microsoft 365: una suscripción vencida (0 contratadas, 5 asignadas) y otra normal.
set local role service_role;
select is(sincronizar_licencias('00000000-0000-0000-0000-00000000000a',
  '[{"sku":"s1","nombre":"ENTERPRISEPACK","contratadas":0,"asignadas":5},{"sku":"s2","nombre":"SPB","contratadas":10,"asignadas":2}]',
  '[{"ad_id":"a1","skus":["s1"]},{"ad_id":"a4","skus":["s2"]},{"ad_id":"solo-nube","skus":["s2"]}]') ->> 'sin_persona', '1',
  'Una cuenta que no es empleado se cuenta aparte');
select is((select (contratadas, asignadas, precio_unitario, suite)::text from productos_software where sku = 's1'), '(0,5,,"Microsoft 365")',
  'Un SKU vencido se crea sin error, sin precio y en la suite Microsoft 365');
select is((select count(*)::int from asignaciones_licencia where origen = 'M365' and activo), 2, 'Crea las licencias de Microsoft 365 de cada empleado');

-- Lo asignado a mano se adopta; lo quitado en Microsoft 365 se da de baja.
reset role;
insert into asignaciones_licencia (empresa_id, persona_id, producto_id)
select '00000000-0000-0000-0000-00000000000a', x.id, ps.id from personas x, productos_software ps where x.ad_id = 'a1' and ps.sku = 's2';
set local role service_role;
select sincronizar_licencias('00000000-0000-0000-0000-00000000000a',
  '[{"sku":"s1","nombre":"ENTERPRISEPACK","contratadas":0,"asignadas":5},{"sku":"s2","nombre":"SPB","contratadas":10,"asignadas":2}]',
  '[{"ad_id":"a1","skus":["s1","s2"]}]');
select is((select string_agg(origen, ',') from asignaciones_licencia a join productos_software ps on ps.id = a.producto_id
  join personas x on x.id = a.persona_id where x.ad_id = 'a1' and ps.sku = 's2'), 'M365', 'Una licencia asignada a mano se adopta sin duplicarse');
select is((select a.baja_motivo from asignaciones_licencia a join personas x on x.id = a.persona_id where x.ad_id = 'a4'),
  'Quitada en Microsoft 365', 'Una licencia quitada en Microsoft 365 se da de baja');

-- Deshabilitado en AD: baja, se liberan sus licencias de SIGI y las de Microsoft 365 siguen (alerta).
select sincronizar_empleados('00000000-0000-0000-0000-00000000000a', '[
  {"ad_id":"a1","nombre":"Ana Gómez","correo":"ana@a.do","cargo":"Analista","departamento":"Contabilidad","activo":false},
  {"ad_id":"a2","nombre":"Luis Pérez","correo":"luis@a.do","departamento":"Compras","activo":true},
  {"ad_id":"a4","nombre":"Pedro Ruiz","departamento":"Tesorería","telefono":"809-555-0101","activo":true}]');
select is((select (activo, baja_motivo)::text from personas where ad_id = 'a1'), '(f,"Deshabilitado en AD")', 'Deshabilitado en AD = baja');
select is((select string_agg(a.origen || ':' || a.activo, ',' order by a.origen, a.activo) from asignaciones_licencia a join personas x on x.id = a.persona_id where x.ad_id = 'a1'),
  'M365:true,M365:true,SIGI:false,SIGI:false', 'Se liberan sus licencias de SIGI; las de Microsoft 365 siguen');

-- Protección: con 12 activas, quitar 6 de golpe no se aplica; con «Permitir bajas masivas», sí.
select sincronizar_empleados('00000000-0000-0000-0000-00000000000a', (select jsonb_agg(jsonb_build_object('ad_id', 'e' || i, 'nombre', 'Empleado ' || i, 'activo', true))
  || '[{"ad_id":"a2","nombre":"Luis Pérez","activo":true},{"ad_id":"a4","nombre":"Pedro Ruiz","activo":true}]'::jsonb from generate_series(1, 10) i));
select is((sincronizar_empleados('00000000-0000-0000-0000-00000000000a', (select jsonb_agg(jsonb_build_object('ad_id', 'e' || i, 'nombre', 'Empleado ' || i, 'activo', true)) from generate_series(1, 6) i))) ->> 'error',
  'demasiadas bajas', 'Seis bajas de doce no se aplican');
select is((select count(*)::int from personas where empresa_id = '00000000-0000-0000-0000-00000000000a' and activo), 12, 'Nadie fue dado de baja');
select is((sincronizar_empleados('00000000-0000-0000-0000-00000000000a', (select jsonb_agg(jsonb_build_object('ad_id', 'e' || i, 'nombre', 'Empleado ' || i, 'activo', true)) from generate_series(1, 6) i), true)) ->> 'bajas',
  '6', 'Con «Permitir bajas masivas» se aplican');
select is((sincronizar_empleados('00000000-0000-0000-0000-00000000000a', (select jsonb_agg(jsonb_build_object('ad_id', 'e' || i, 'nombre', 'Empleado ' || i, 'activo', true)) from generate_series(1, 5) i))) ->> 'bajas',
  '1', 'Una sola baja se aplica aunque pase del 20 %');

-- Lista vacía e interruptor apagado: no cambian nada y queda registrado.
select is(sincronizar_empleados('00000000-0000-0000-0000-00000000000a', '[]') ->> 'error', 'sin usuarios', 'Una lista vacía no se aplica');
select is(sincronizar_empleados('00000000-0000-0000-0000-00000000000b', '[{"ad_id":"b1","nombre":"Otra","activo":true}]') ->> 'apagada', 'true', 'Con el interruptor apagado no cambia nada');
reset role;
select is((select count(*)::int from personas where empresa_id = '00000000-0000-0000-0000-00000000000b'), 0, 'La empresa apagada sigue sin personas');

select * from finish();
rollback;
