# Parcs de véhicules (saisie manuelle)

Un fichier `<id du réseau>.toml` par réseau (même `id` que dans `networks.json`). Le pipeline le
publie en `docs/data/<id>/fleet.json`, et l'app affiche le modèle du véhicule en croisant le numéro
de parc du temps réel (`vehicle.label`, ou `vehicle.id`) avec ce fichier.

```toml
# Série de véhicules : numéros 101 à 130
[[series]]
from = 101
to = 130
model = "Heuliez GX 337"
length = 12        # mètres
doors = 3
energy = "diesel"  # facultatif : diesel, hybride, électrique, GNV, hydrogène
year = 2019        # facultatif

# Préfixe ou zéros devant le numéro : prefix = "T", width = 3  -> T001, T002…

# Un véhicule précis (l'emporte sur la série)
[vehicles."115"]
notes = "Livrée spéciale"
```

Sources : uniquement des données publiques ou vérifiées soi-même (pas de copie d'une base tierce
sans l'accord de son auteur).
