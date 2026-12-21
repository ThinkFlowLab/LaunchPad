-- Retire the parallel public_board_managed system (#233); the visual public board editor now operates
-- directly on existing public_board_extensions custom static-site tabs.
DROP TABLE IF EXISTS public_board_managed_step_bindings;
DROP TABLE IF EXISTS public_board_managed_revisions;
DROP TABLE IF EXISTS public_board_managed;

-- Clean up legacy schedules created exclusively for the retired 'board.ai_step' handler.
DELETE FROM schedule_business_runs
  WHERE workflow = 'board.ai_step'
     OR occurrence_id IN (
       SELECT o.id FROM schedule_occurrences o
       JOIN schedules s ON s.id = o.schedule_id
       WHERE CASE
         WHEN s.spec LIKE '{%' AND s.spec LIKE '%"board.ai_step"%' THEN (s.spec::jsonb->>'workflow') = 'board.ai_step'
         ELSE false
       END
     );
DELETE FROM schedule_occurrences
  WHERE schedule_id IN (
    SELECT id FROM schedules
    WHERE CASE
      WHEN spec LIKE '{%' AND spec LIKE '%"board.ai_step"%' THEN (spec::jsonb->>'workflow') = 'board.ai_step'
      ELSE false
    END
  );
DELETE FROM schedule_budgets
  WHERE scope = 'schedule'
    AND scope_id IN (
      SELECT id FROM schedules
      WHERE CASE
        WHEN spec LIKE '{%' AND spec LIKE '%"board.ai_step"%' THEN (spec::jsonb->>'workflow') = 'board.ai_step'
        ELSE false
      END
    );
DELETE FROM schedules
  WHERE CASE
    WHEN spec LIKE '{%' AND spec LIKE '%"board.ai_step"%' THEN (spec::jsonb->>'workflow') = 'board.ai_step'
    ELSE false
  END;
