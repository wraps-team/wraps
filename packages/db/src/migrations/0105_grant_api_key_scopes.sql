-- Grant the API key scopes added alongside this migration.
-- A key holding every one of the twelve earlier scopes (a full-access key)
-- gains all six new ones; a key holding all six earlier read scopes (a
-- read-only key) gains the three new read ones. Containment is set-based, so
-- scope order and extra scopes don't matter. A scope the key already holds is
-- never added twice, so running this again changes nothing. Every other key is
-- left as it is.
UPDATE "api_key"
SET "permissions" = (
  "permissions"::jsonb || COALESCE((
    SELECT jsonb_agg(added.scope ORDER BY added.position)
    FROM jsonb_array_elements(
      '["connections:read","connections:write","agents:read","agents:write","inbound:read","events:write"]'::jsonb
    ) WITH ORDINALITY AS added(scope, position)
    WHERE NOT ("permissions"::jsonb @> jsonb_build_array(added.scope))
  ), '[]'::jsonb)
)::json
WHERE "permissions"::jsonb @> '["contacts:read","contacts:write","topics:read","topics:write","segments:read","segments:write","campaigns:read","campaigns:write","workflows:read","workflows:write","analytics:read","send:email"]'::jsonb
  AND NOT ("permissions"::jsonb @> '["connections:read","connections:write","agents:read","agents:write","inbound:read","events:write"]'::jsonb);
--> statement-breakpoint
UPDATE "api_key"
SET "permissions" = (
  "permissions"::jsonb || COALESCE((
    SELECT jsonb_agg(added.scope ORDER BY added.position)
    FROM jsonb_array_elements(
      '["connections:read","agents:read","inbound:read"]'::jsonb
    ) WITH ORDINALITY AS added(scope, position)
    WHERE NOT ("permissions"::jsonb @> jsonb_build_array(added.scope))
  ), '[]'::jsonb)
)::json
WHERE "permissions"::jsonb @> '["contacts:read","topics:read","segments:read","campaigns:read","workflows:read","analytics:read"]'::jsonb
  AND NOT ("permissions"::jsonb @> '["connections:read","agents:read","inbound:read"]'::jsonb);
