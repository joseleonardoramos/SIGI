-- Empleados y licencias: personas y licencias leídas de Microsoft 365 (el AD de cada empresa se sincroniza
-- con Entra Connect), licencias asignadas en SIGI y costo por empleado, departamento y área.
-- La función de Supabase «sincronizar» lee Microsoft Graph y llama a sincronizar_empleados y sincronizar_licencias.
-- Cada empresa enciende o apaga cada fuente; apagadas = todo manual. Nada se borra.

-- ---------------------------------------------------------------------------
-- Personas: datos que llegan de AD y su departamento.
-- ---------------------------------------------------------------------------
alter table personas
  add column departamento_id uuid,
  add column correo text,
  add column usuario_ad text,
  add column telefono text,
  add column jefe text,
  add column oficina text,
  add column ad_id text,          -- onPremisesImmutableId (objectGUID de AD en base64). Con valor = vino de AD.
  add column departamento_ad text, -- último departamento recibido de AD: si cambia, manda AD; si no, se conserva lo editado
  add foreign key (departamento_id, area_id) references departamentos (id, area_id),
  add constraint personas_departamento_con_area check (departamento_id is null or area_id is not null);
create unique index personas_ad_id on personas (empresa_id, ad_id);

-- ---------------------------------------------------------------------------
-- Software: suite, tipo de licencia de Microsoft (SKU) y si se asigna por persona.
-- ---------------------------------------------------------------------------
alter table productos_software
  add column suite text,
  add column sku text,
  add column por_usuario boolean not null default false, -- los existentes conservan su «asignadas» cargada a mano
  add unique (id, empresa_id),
  alter column precio_unitario drop not null,             -- un SKU nuevo llega sin precio: «Falta precio»
  drop constraint productos_software_contratadas_check,
  add constraint productos_software_contratadas_check check (contratadas >= 0), -- Microsoft da 0 en vencidas o gratuitas
  drop constraint productos_software_check,
  -- En Microsoft las asignadas pueden superar a las contratadas (suscripción vencida con licencias puestas).
  add constraint productos_software_check check (sku is not null or asignadas <= contratadas);
alter table productos_software alter column por_usuario set default true;
create unique index productos_software_sku on productos_software (empresa_id, sku);

-- ---------------------------------------------------------------------------
-- Líneas de flota: a quién está asignada (opcional).
-- ---------------------------------------------------------------------------
alter table lineas_flota
  add column persona_id uuid,
  add foreign key (persona_id, empresa_id) references personas (id, empresa_id);

-- ---------------------------------------------------------------------------
-- Interruptores por empresa. Apagados por defecto (manual, como hasta hoy).
-- ---------------------------------------------------------------------------
alter table empresas
  add column sincroniza_empleados boolean not null default false,
  add column sincroniza_licencias boolean not null default false;

-- ---------------------------------------------------------------------------
-- Licencias asignadas a cada persona. origen SIGI = a mano; M365 = leída de Microsoft 365.
-- ---------------------------------------------------------------------------
create table asignaciones_licencia (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references empresas (id),
  persona_id uuid not null,
  producto_id uuid not null,
  origen text not null default 'SIGI' check (origen in ('SIGI', 'M365')),
  desde date not null default current_date,
  activo boolean not null default true,
  creado_en timestamptz not null default now(),
  creado_por uuid default auth.uid(),
  baja_en timestamptz,
  baja_por uuid,
  baja_motivo text,
  foreign key (persona_id, empresa_id) references personas (id, empresa_id),
  foreign key (producto_id, empresa_id) references productos_software (id, empresa_id)
);
create unique index asignaciones_licencia_activa on asignaciones_licencia (persona_id, producto_id) where activo;
create index on asignaciones_licencia (producto_id) where activo;

alter table asignaciones_licencia enable row level security;
create trigger a_control before insert or update on asignaciones_licencia for each row execute function public.trg_control();
create trigger z_bitacora after insert or update on asignaciones_licencia for each row execute function public.trg_bitacora();
create trigger sin_borrado before delete on asignaciones_licencia for each row execute function public.trg_sin_borrado();
create trigger sin_vaciar before truncate on asignaciones_licencia for each statement execute function public.trg_sin_borrado();
-- Dice qué usa cada persona: como el personal, solo Administrador y Captura. Desde la pantalla solo se asigna a mano.
create policy asignaciones_leer on asignaciones_licencia for select to authenticated using (public.puede_escribir(empresa_id));
create policy asignaciones_crear on asignaciones_licencia for insert to authenticated with check (public.puede_escribir(empresa_id) and origen = 'SIGI');
create policy asignaciones_editar on asignaciones_licencia for update to authenticated using (public.puede_escribir(empresa_id)) with check (public.puede_escribir(empresa_id));
revoke all on asignaciones_licencia from anon;
revoke delete, truncate on asignaciones_licencia from authenticated;

-- ---------------------------------------------------------------------------
-- Registro de cada corrida (alimenta «Última: hoy 09:00» y la alerta de sincronización detenida).
-- Solo agrega; lo escriben las funciones de sincronización con el rol de servicio.
-- ---------------------------------------------------------------------------
create table sincronizaciones (
  id bigint generated always as identity primary key,
  empresa_id uuid not null references empresas (id),
  fuente text not null check (fuente in ('Empleados', 'Licencias')),
  ocurrido_en timestamptz not null default now(),
  resumen jsonb,
  error text
);
create index on sincronizaciones (empresa_id, fuente, ocurrido_en desc);
alter table sincronizaciones enable row level security;
create trigger solo_agregar before update or delete on sincronizaciones for each row execute function public.trg_solo_agregar();
create trigger sin_vaciar before truncate on sincronizaciones for each statement execute function public.trg_solo_agregar();
create policy sincronizaciones_leer on sincronizaciones for select to authenticated using (public.puede_escribir(empresa_id));
revoke all on sincronizaciones from anon;
revoke insert, update, delete, truncate on sincronizaciones from authenticated;

-- ---------------------------------------------------------------------------
-- «Asignadas» se cuenta sola en los productos que se asignan por persona y no vienen de Microsoft.
-- ---------------------------------------------------------------------------
create function public.contar_asignadas() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.por_usuario and new.sku is null then
    new.asignadas := (select count(*) from public.asignaciones_licencia a where a.producto_id = new.id and a.activo);
  end if;
  return new;
end;
$$;
create trigger b_asignadas before insert or update on productos_software for each row execute function public.contar_asignadas();

-- Cada asignación que entra o sale vuelve a contar su producto (el trigger de arriba hace la cuenta).
create function public.recontar_producto() returns trigger
language plpgsql set search_path = ''
as $$
begin
  update public.productos_software set asignadas = asignadas where id = new.producto_id;
  return null;
end;
$$;
create trigger y_recontar after insert or update of activo on asignaciones_licencia for each row execute function public.recontar_producto();

-- Al dar de baja a una persona se liberan sus licencias asignadas en SIGI. Las de Microsoft 365 se quedan:
-- reflejan lo que Microsoft cobra y generan la alerta «dado de baja pero con licencia en Microsoft 365».
create function public.liberar_licencias() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if old.activo and not new.activo then
    update public.asignaciones_licencia set activo = false, baja_motivo = 'Persona dada de baja: ' || new.baja_motivo
    where persona_id = new.id and activo and origen = 'SIGI';
  end if;
  return null;
end;
$$;
create trigger y_liberar after update of activo on personas for each row execute function public.liberar_licencias();

-- ---------------------------------------------------------------------------
-- Sincronización de empleados. p_usuarios: [{ad_id, nombre, correo, usuario_ad, cargo, departamento,
-- telefono, jefe, oficina, activo}], solo usuarios que vienen de AD.
-- Corre con el rol de servicio (auth.uid() nulo): trg_control acepta las bajas y la bitácora queda sin usuario.
-- ---------------------------------------------------------------------------
create function public.sincronizar_empleados(p_empresa uuid, p_usuarios jsonb, p_permitir_bajas boolean default false)
returns jsonb
language plpgsql set search_path = ''
as $$
declare
  u jsonb;
  p public.personas;
  v_id uuid;
  v_n int;
  v_depto uuid;
  v_area uuid;
  v_activos int;
  v_a_baja int;
  r jsonb := jsonb_build_object('nuevas', 0, 'enlazadas', 0, 'cambios', 0, 'bajas', 0, 'reactivadas', 0, 'por_enlazar', '[]'::jsonb, 'sin_departamento', 0);
begin
  perform pg_advisory_xact_lock(hashtext('sincronizar:' || p_empresa)); -- una corrida a la vez por empresa

  if not coalesce((select e.sincroniza_empleados from public.empresas e where e.id = p_empresa), false) then
    insert into public.sincronizaciones (empresa_id, fuente, resumen) values (p_empresa, 'Empleados', '{"apagada": true}');
    return '{"apagada": true}';
  end if;
  if jsonb_typeof(p_usuarios) is distinct from 'array' or jsonb_array_length(p_usuarios) = 0 then
    insert into public.sincronizaciones (empresa_id, fuente, error)
    values (p_empresa, 'Empleados', 'Microsoft 365 no devolvió usuarios: no se aplicó nada.');
    return '{"error": "sin usuarios"}';
  end if;

  -- Protección: no aplica nada si daría de baja a más de 5 personas y a más del 20 % de las activas que vienen de AD.
  select count(*) filter (where x.activo),
         count(*) filter (where x.activo and not exists (
           select 1 from jsonb_array_elements(p_usuarios) e where e ->> 'ad_id' = x.ad_id and (e ->> 'activo')::boolean))
  into v_activos, v_a_baja
  from public.personas x where x.empresa_id = p_empresa and x.ad_id is not null;
  if not p_permitir_bajas and v_a_baja > 5 and v_a_baja > v_activos * 0.2 then
    insert into public.sincronizaciones (empresa_id, fuente, error) values (p_empresa, 'Empleados',
      format('Se darían de baja %s de %s personas: no se aplicó nada. Si es correcto, use «Sincronizar ahora» con «Permitir bajas masivas».', v_a_baja, v_activos));
    return jsonb_build_object('error', 'demasiadas bajas', 'bajas', v_a_baja);
  end if;

  for u in select * from jsonb_array_elements(p_usuarios) loop
    select * into p from public.personas x where x.empresa_id = p_empresa and x.ad_id = u ->> 'ad_id';
    if not found then
      if not (u ->> 'activo')::boolean then continue; end if; -- deshabilitado y nunca visto: no se crea
      -- Enlaza a una persona creada a mano: mismo correo, o el mismo nombre si no tiene correo.
      select count(*), (array_agg(x.id))[1] into v_n, v_id from public.personas x
      where x.empresa_id = p_empresa and x.ad_id is null
        and case when x.correo is not null then lower(x.correo) = lower(u ->> 'correo') else lower(btrim(x.nombre)) = lower(btrim(u ->> 'nombre')) end;
      if v_n > 1 then
        r := jsonb_set(r, '{por_enlazar}', (r -> 'por_enlazar') || to_jsonb(u ->> 'nombre'));
        continue;
      elsif v_n = 1 then
        update public.personas set ad_id = u ->> 'ad_id' where id = v_id;
        r := jsonb_set(r, '{enlazadas}', to_jsonb((r ->> 'enlazadas')::int + 1));
      else
        insert into public.personas (empresa_id, nombre, ad_id) values (p_empresa, u ->> 'nombre', u ->> 'ad_id') returning id into v_id;
        r := jsonb_set(r, '{nuevas}', to_jsonb((r ->> 'nuevas')::int + 1));
      end if;
      select * into p from public.personas x where x.id = v_id;
    end if;

    -- Departamento: si cambió en AD, manda AD (por nombre, en toda la empresa); si no, se conserva lo editado en SIGI.
    v_depto := p.departamento_id;
    v_area := p.area_id;
    if (u ->> 'departamento') is distinct from p.departamento_ad then
      select count(*), (array_agg(d.id))[1], (array_agg(d.area_id))[1] into v_n, v_depto, v_area
      from public.departamentos d
      where d.empresa_id = p_empresa and d.activo and lower(d.nombre) = lower(btrim(u ->> 'departamento'));
      if v_n <> 1 then v_depto := null; v_area := p.area_id; end if; -- no existe o está en dos áreas: alerta
    end if;
    if v_depto is null then r := jsonb_set(r, '{sin_departamento}', to_jsonb((r ->> 'sin_departamento')::int + 1)); end if;

    update public.personas set
      nombre = coalesce(nullif(btrim(u ->> 'nombre'), ''), nombre), cargo = u ->> 'cargo', correo = u ->> 'correo',
      usuario_ad = u ->> 'usuario_ad', telefono = u ->> 'telefono', jefe = u ->> 'jefe', oficina = u ->> 'oficina',
      departamento_ad = u ->> 'departamento', departamento_id = v_depto, area_id = v_area
    where id = p.id
      and (nombre, cargo, correo, usuario_ad, telefono, jefe, oficina, departamento_ad, departamento_id, area_id)
          is distinct from (coalesce(nullif(btrim(u ->> 'nombre'), ''), nombre), u ->> 'cargo', u ->> 'correo', u ->> 'usuario_ad',
                            u ->> 'telefono', u ->> 'jefe', u ->> 'oficina', u ->> 'departamento', v_depto, v_area);
    if found then r := jsonb_set(r, '{cambios}', to_jsonb((r ->> 'cambios')::int + 1)); end if;

    if (u ->> 'activo')::boolean and not p.activo then
      update public.personas set activo = true where id = p.id;
      r := jsonb_set(r, '{reactivadas}', to_jsonb((r ->> 'reactivadas')::int + 1));
    elsif not (u ->> 'activo')::boolean and p.activo then
      update public.personas set activo = false, baja_motivo = 'Deshabilitado en AD' where id = p.id;
      r := jsonb_set(r, '{bajas}', to_jsonb((r ->> 'bajas')::int + 1));
    end if;
  end loop;

  -- Las que vinieron de AD y ya no aparecen. Las creadas a mano (sin ad_id) no se tocan.
  update public.personas x set activo = false, baja_motivo = 'No existe en AD'
  where x.empresa_id = p_empresa and x.ad_id is not null and x.activo
    and not exists (select 1 from jsonb_array_elements(p_usuarios) e where e ->> 'ad_id' = x.ad_id);
  get diagnostics v_n = row_count;
  r := jsonb_set(r, '{bajas}', to_jsonb((r ->> 'bajas')::int + v_n));

  insert into public.sincronizaciones (empresa_id, fuente, resumen) values (p_empresa, 'Empleados', r);
  return r;
end;
$$;

-- ---------------------------------------------------------------------------
-- Sincronización de licencias. p_skus: [{sku, nombre, contratadas, asignadas}];
-- p_licencias: [{ad_id, skus: [sku…]}] de los usuarios que vienen de AD.
-- ---------------------------------------------------------------------------
create function public.sincronizar_licencias(p_empresa uuid, p_skus jsonb, p_licencias jsonb, p_permitir_bajas boolean default false)
returns jsonb
language plpgsql set search_path = ''
as $$
declare
  s jsonb;
  v_pares text[]; -- persona_id || producto_id que Microsoft dice que existen
  v_activas int;
  v_a_baja int;
  v_n int;
  r jsonb := jsonb_build_object('productos_nuevos', 0, 'nuevas', 0, 'adoptadas', 0, 'bajas', 0, 'sin_persona', 0);
begin
  perform pg_advisory_xact_lock(hashtext('sincronizar:' || p_empresa));

  if not coalesce((select e.sincroniza_licencias from public.empresas e where e.id = p_empresa), false) then
    insert into public.sincronizaciones (empresa_id, fuente, resumen) values (p_empresa, 'Licencias', '{"apagada": true}');
    return '{"apagada": true}';
  end if;
  if jsonb_typeof(p_skus) is distinct from 'array' or jsonb_array_length(p_skus) = 0 then
    insert into public.sincronizaciones (empresa_id, fuente, error)
    values (p_empresa, 'Licencias', 'Microsoft 365 no devolvió tipos de licencia: no se aplicó nada.');
    return '{"error": "sin licencias"}';
  end if;

  -- Un producto por tipo de licencia, en la suite «Microsoft 365». El precio lo pone usted en Software.
  for s in select * from jsonb_array_elements(p_skus) loop
    update public.productos_software set contratadas = (s ->> 'contratadas')::int, asignadas = (s ->> 'asignadas')::int
    where empresa_id = p_empresa and sku = s ->> 'sku';
    if not found then
      insert into public.productos_software (empresa_id, nombre, tipo, unidad, contratadas, asignadas, moneda, periodicidad,
                                             inicio, renovacion, suite, sku, por_usuario)
      values (p_empresa, s ->> 'nombre', 'SaaS', 'Usuario', (s ->> 'contratadas')::int, (s ->> 'asignadas')::int, 'US$', 'Mensual',
              current_date, 'Automática', 'Microsoft 365', s ->> 'sku', true);
      r := jsonb_set(r, '{productos_nuevos}', to_jsonb((r ->> 'productos_nuevos')::int + 1));
    end if;
  end loop;

  select coalesce(array_agg(distinct x.id::text || ps.id::text), '{}') into v_pares
  from jsonb_array_elements(coalesce(p_licencias, '[]')) l
  join public.personas x on x.empresa_id = p_empresa and x.ad_id = l ->> 'ad_id'
  cross join jsonb_array_elements_text(l -> 'skus') k
  join public.productos_software ps on ps.empresa_id = p_empresa and ps.sku = k;
  select count(*) into v_n from jsonb_array_elements(coalesce(p_licencias, '[]')) l
  where not exists (select 1 from public.personas x where x.empresa_id = p_empresa and x.ad_id = l ->> 'ad_id');
  r := jsonb_set(r, '{sin_persona}', to_jsonb(v_n));

  -- Protección, igual que en empleados.
  select count(*), count(*) filter (where not (a.persona_id::text || a.producto_id::text = any (v_pares)))
  into v_activas, v_a_baja
  from public.asignaciones_licencia a where a.empresa_id = p_empresa and a.activo and a.origen = 'M365';
  if not p_permitir_bajas and v_a_baja > 5 and v_a_baja > v_activas * 0.2 then
    insert into public.sincronizaciones (empresa_id, fuente, error) values (p_empresa, 'Licencias',
      format('Se quitarían %s de %s licencias: no se aplicó nada. Si es correcto, use «Sincronizar ahora» con «Permitir bajas masivas».', v_a_baja, v_activas));
    return jsonb_build_object('error', 'demasiadas bajas', 'bajas', v_a_baja);
  end if;

  -- Lo asignado a mano que Microsoft también asigna pasa a ser de Microsoft (no se duplica).
  update public.asignaciones_licencia a set origen = 'M365'
  where a.empresa_id = p_empresa and a.activo and a.origen = 'SIGI' and a.persona_id::text || a.producto_id::text = any (v_pares);
  get diagnostics v_n = row_count;
  r := jsonb_set(r, '{adoptadas}', to_jsonb(v_n));

  insert into public.asignaciones_licencia (empresa_id, persona_id, producto_id, origen)
  select p_empresa, left(k, 36)::uuid, right(k, 36)::uuid, 'M365' from unnest(v_pares) k
  where not exists (select 1 from public.asignaciones_licencia a
                    where a.activo and a.persona_id = left(k, 36)::uuid and a.producto_id = right(k, 36)::uuid);
  get diagnostics v_n = row_count;
  r := jsonb_set(r, '{nuevas}', to_jsonb(v_n));

  update public.asignaciones_licencia a set activo = false, baja_motivo = 'Quitada en Microsoft 365'
  where a.empresa_id = p_empresa and a.activo and a.origen = 'M365' and not (a.persona_id::text || a.producto_id::text = any (v_pares));
  get diagnostics v_n = row_count;
  r := jsonb_set(r, '{bajas}', to_jsonb(v_n));

  insert into public.sincronizaciones (empresa_id, fuente, resumen) values (p_empresa, 'Licencias', r);
  return r;
end;
$$;

-- Solo las llama la función «sincronizar» del servidor, con el rol de servicio. Nadie desde la pantalla.
revoke execute on function public.sincronizar_empleados(uuid, jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.sincronizar_licencias(uuid, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.sincronizar_empleados(uuid, jsonb, boolean) to service_role;
grant execute on function public.sincronizar_licencias(uuid, jsonb, jsonb, boolean) to service_role;
