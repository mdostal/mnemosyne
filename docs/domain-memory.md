# PANT-2988 • Domain memory for standalone apps

Ship a separate Node package so file-only apps need no service or runtime dependencies.
Keep the service layer registry and existing search defaults unchanged.

See the [drop-in package](../plugin/README.md) for binding and attachment. Each example lists allowed intents for every layer.

- [GigRadar](../plugin/examples/gigradar.layers.yaml) separates career evidence, answers, company positioning, pipeline outcomes and scam signals.
- [Cardea](../plugin/examples/cardea.layers.yaml) keeps private availability separate from greeting, transcript and screening tools.
- [Rolodex](../plugin/examples/rolodex.layers.yaml) separates profiles, meeting history, introduction paths and agreements.

## Acceptance and design review

- Validate all 13 reference layers before binding. The host selects the user root,
  owner and boundary. Check each operation against exact IDs and intents.
  Test calendar access from a persona, mutations, foreign imports and linked paths.
- Keep Markdown authoritative on every write. Test restart, deduplication,
  export policy and import. An unavailable index must leave usable local data
  with explicit degradation.
- Allow a host to attach isolated vector and Graphify indexes. A shared search
  with a tag would still send private queries to a shared backend. Require
  dedicated adapters and resolve ranked IDs only against verified local files.
  Test both repository adapters with local fixtures. Graphify refresh belongs
  to the host. Avoid uploading historical records on attachment.
- Ship the three manifests and integration instructions in the package.
  Application migrations, hosting, provisioning and model training are outside this change.
