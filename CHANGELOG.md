# Changelog

## [0.14.1] - 2026-11-03

- Compatible with pi 1.5.0: the `memory_write` / `memory_forget` enum parameters
  (`scope`, `category`, `target`) are built with a local `StringEnum` helper so
  their argument types stay precise. pi 1.5.0 moved tool-argument validation to
  `@earendil-works/pi-schema`, and its `StringEnum` no longer composes inside a
  TypeBox `Type.Object`; the tool schema and runtime validation are unchanged.

## [0.14.0] - 2026-10-14

- Quoted actions in a saved entry are fenced as non-executable, and the session
  observer keeps working under context pressure.
