# ADR 0128: CLI creation reasoning

Status: Accepted

## Context

The management CLI creates missions over REST, while Protocol already accepts initial objective reasoning effort. Immediate prompt launch must retain the selected settings.

## Decision

Add optional reasoningEffort to each REST mission creation objective and forward it to the existing objective service. The CLI exposes the corresponding creation flag and includes the returned model and effort when it launches the same selected agent. Existing omitted values and authorization remain unchanged.

## Consequences

CLI and REST consumers can create a mission with a complete assignment in one request. Existing clients remain compatible; the API description and generated types change with the implementation.
