"""Simulated adapters: deterministic, seeded, no network."""

from cervantes_compute.adapters.simulated.execution import SimulatedExecutionBackend
from cervantes_compute.adapters.simulated.identity import SimulatedIdentityProvider
from cervantes_compute.adapters.simulated.inventory import SimulatedWorkerInventory
from cervantes_compute.adapters.simulated.source import SimulatedSourceCodeProvider

__all__ = [
    "SimulatedExecutionBackend",
    "SimulatedIdentityProvider",
    "SimulatedSourceCodeProvider",
    "SimulatedWorkerInventory",
]
