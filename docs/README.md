# Bayes documentation

`docs/` is for human readers. These guides may explain context and walk through
steps in detail, including requirements also stated in agent guidance when useful.
Agent instructions live in `CODING_STANDARDS.md` at the repository root.

Start with the task you want to do:

| Task | Guide |
| --- | --- |
| Configure and run a public checkout | [Local development](development.md) |
| Understand runtime data flow | [Architecture](architecture.md) |
| Understand the testing direction | [Testing for refactoring](testing.md) |
| Use the generated API reference and client workflows | [Client integration](client-integration.md) |
| Understand the Atlos collection rate and retired display experiments | [Collection rate decision memo](MEMO.md) |
| Inspect the experimental aggregate and long-term history | [Community collection rates](progress-collection.md) |
| Interpret accepted sync counts and server-side observations | [Backend usage metrics](service-usage.md) |
| Understand heatmap preferences, storage, publication and rollout | [Community footprint heatmap](heatmap.md) |
| Operate or deploy your own installation | [Operations](operations.md) |
| Set up local data files | [Data templates](../templates/README.md) |
| Work on HTTP modules | [Route conventions](../src/routes/README.md) |
| Work on cached public reads | [Public read conventions](../src/publicRead/README.md) |
| Work on error logging and request archives | [Tail Worker and Logpush](../oem-logger/README.md) |
| Configure suggestions and Discord delivery | [OEM feedback Worker](../oem-feedback/README.md) |
| Work on image processing | [Transcoder](../containers/oem_imgTrans/README.md) |

## Maintaining these guides

Keep maintained guides directly under `docs/`. Put temporary reports, migration
plans, and measurement evidence in a subdirectory such as `docs/local/`.
The `/docs/*/` Git rule ignores direct subdirectories and their contents;
files directly under `docs/` are tracked normally. Review new documentation
for private configuration and data before committing.
