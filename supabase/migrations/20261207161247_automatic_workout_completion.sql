-- Статус тренировки следует за явно отмеченными подходами, в том числе при офлайн-синхронизации.
create function public.sync_workout_completion(p_workout uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  marked_at timestamptz;
  has_done boolean;
begin
  -- Две одновременные отметки одной тренировки пересчитываются последовательно.
  select w.completed_at into marked_at from public.workouts w where w.id = p_workout for no key update;
  if not found then return; end if;
  select exists (
    select 1 from public.workout_items i
    join public.set_results r on r.item_id = i.id and r.done
    where i.workout_id = p_workout
  ) into has_done;
  if has_done = (marked_at is not null) then return; end if;
  update public.workouts set completed_at = case when has_done then now() else null end
  where id = p_workout;
end
$$;
revoke all on function public.sync_workout_completion(uuid) from public, anon, authenticated;

create function public.on_set_completion_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if old.done is not distinct from new.done and old.item_id = new.item_id then return null; end if;
  end if;
  if tg_op <> 'INSERT' then
    if old.done then
      perform public.sync_workout_completion((select i.workout_id from public.workout_items i where i.id = old.item_id));
    end if;
  end if;
  if tg_op <> 'DELETE' then
    if new.done then
      perform public.sync_workout_completion((select i.workout_id from public.workout_items i where i.id = new.item_id));
    end if;
  end if;
  return null;
end
$$;
revoke all on function public.on_set_completion_changed() from public, anon, authenticated;

create trigger set_completion_changed
after insert or update of done, item_id or delete on public.set_results
for each row execute function public.on_set_completion_changed();

-- При каскадном удалении подхода родительское задание уже может быть удалено.
create function public.on_workout_item_completion_deleted() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.sync_workout_completion(old.workout_id);
  return null;
end
$$;
revoke all on function public.on_workout_item_completion_deleted() from public, anon, authenticated;
create trigger workout_item_completion_deleted after delete on public.workout_items
for each row execute function public.on_workout_item_completion_deleted();

-- Старые клиенты не смогут отметить пустую тренировку кнопкой.
create or replace function public.complete_workout(p_id uuid, p_at timestamptz default now()) returns void
language sql security definer set search_path = '' as $$
  select public.sync_workout_completion(w.id) from public.workouts w
  where w.id = p_id and w.athlete_id = auth.uid() and public.has_access(auth.uid())
$$;

-- Учитываем уже поставленные галочки без рассылки старых уведомлений.
-- Ранее установленные вручную отметки оставляем в истории.
alter table public.workouts disable trigger workout_completed;
update public.workouts w set completed_at = marked.first_at
from (
  select i.workout_id, min(r.updated_at) as first_at
  from public.workout_items i join public.set_results r on r.item_id = i.id and r.done
  group by i.workout_id
) marked
where w.id = marked.workout_id and w.completed_at is null;
alter table public.workouts enable trigger workout_completed;
