-- Discard topics that still include another person's private memory, and their areas.
DELETE FROM concepts WHERE id IN (
  SELECT unnest(ARRAY[c.id, c.parent_id])
  FROM concepts c JOIN concept_memories cm ON cm.concept_id = c.id
  JOIN memories m ON m.id = cm.memory_id
  WHERE c.owner <> m.owner AND m.scope <> 'team'
);
