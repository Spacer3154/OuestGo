<img width="1024" height="1024" alt="Logo-PNG" src="https://github.com/user-attachments/assets/1f87edbe-3e97-492b-8176-fbb94d7d94b5" />


# 🚆🚌 WestGo — Compagnon Mobilité Grand Ouest & Îles Anglo-Normandes

**WestGo** est une application de mobilité multimodale **100 % gratuite, sans serveur (Local-first) et open source**, pensée pour la fluidité au quotidien : du **Finistère (Bibus, BreizhGo, VéloZef)** jusqu'à la **Normandie (Nomad, Twisto, Néva, MOCA et Îles Anglo-Normandes)**, aux **Pays de la Loire (Aléop, Naolib, Ogalo)** et au réseau **SNCF**.

---

## 🌐 Réseaux pris en charge (Plus de 60 réseaux via agrégats Open Data)

Grâce aux agrégats régionaux publiés sur `transport.data.gouv.fr` (Bretagne, Normandie / Atoumod, Pays de la Loire / Destinéo) et aux flux nationaux, **WestGo** couvre l'ensemble des réseaux suivants :

| Territoire | Catégorie | Réseaux intégrables (Ville / Zone) | Formats Open Data |
| :--- | :--- | :--- | :--- |
| **Bretagne** *(29, 22, 35, 56)* | **Régional** | **BreizhGo** (Cars interurbains 22/29/35/56, TER BreizhGo, liaisons maritimes îles bretonnes) | GTFS, NeTEx, GTFS-RT |
| | **Finistère (29)** | **Bibus** (Brest — Tram A, Tram B/BHNS, bus, téléphérique), **QUB** (Quimper), **Linéotim** (Morlaix), **Coralie** (Concarneau), **Ar Bus** (Landerneau), **TBK** (Quimperlé), **Penn Ar Bed** (Ouessant, Molène, Sein), **Le Brestoâ / Passeur de l'Élorn** | GTFS, GTFS-RT, SIRI |
| | **Ille-et-Vilaine (35)** | **STAR** (Rennes — Métro A/B, bus), **MAT** (Saint-Malo), **Surf** (Fougères), **Vitré Communauté**, **Distribus** (Dinard / Côte d'Émeraude) | GTFS, GTFS-RT, SIRI |
| | **Côtes-d'Armor (22)** | **TUB** (Saint-Brieuc), **TILT** (Lannion), **Dinamo** (Dinan), **Distribus** (Lamballe), **Guingamp-Paimpol Mobilité** | GTFS, GTFS-RT |
| | **Morbihan (56)** | **Kicéo** (Vannes), **Izilo** (Lorient), **Glazgo** (Auray-Quiberon), **Pondibus** (Pontivy), **RIV** (Redon), **Compagnie Océane** (Groix, Belle-Île, Houat, Hoëdic) | GTFS, GTFS-RT |
| **Normandie** *(50, 14, 61, 76, 27 & Îles)* | **Régional** | **Nomad** (Trains Nomad, cars interurbains 14/27/50/61/76) | GTFS, NeTEx |
| | **Manche (50)** | **Néva** (Granville Terre et Mer), **Cap Cotentin** (Cherbourg-en-Cotentin), **Cosibus** (Coutances), **Slam** (Saint-Lô) | GTFS, GTFS-RT |
| | **Calvados (14)** | **Twisto** (Caen — Tramway, bus), **Bayeux Intercom**, **Lexobus** (Lisieux), **Hobus** (Honfleur) | GTFS, GTFS-RT |
| | **Seine-Maritime (76)** | **Réseau Astuce** (Rouen — Métro, TEOR, bus), **LiA** (Le Havre — Tramway, bus, funiculaire), **MOCA** (Barentin / Pavilly / Villers-Écalles), **Deep Mob** (Dieppe), **Ficibus** (Fécamp), **Rezo'Bus** (Caux Seine) | GTFS, GTFS-RT, SIRI |
| | **Eure (27) & Orne (61)** | **Transurbain** (Évreux), **SN'go** (Vernon), **Semo** (Louviers), **Alto** (Alençon), **Némus** (Flers), **Argentan Intercom** | GTFS, GTFS-RT |
| | **Îles Anglo-Normandes** | **LibertyBus** (Jersey — Saint-Hélier & toute l'île), **buses.gg** (Guernesey — Saint-Pierre-Port & toute l'île), **Manche Îles Express** (liaisons maritimes Normandie ↔ Îles) | GTFS + JSON statique |
| **Pays de la Loire** *(44, 49, 53, 72, 85)* | **Régional** | **Aléop** (Cars régionaux 44/49/53/72/85, TER Aléop, liaison maritime île d'Yeu / Yeu Continent) | GTFS, GTFS-RT |
| | **Loire-Atlantique (44)** | **Naolib** (Nantes — Tram, Busway, bus, Navibus), **Stran / Ycéo** (Saint-Nazaire), **Lila Presqu'île** (Guérande / La Baule) | GTFS, GTFS-RT, SIRI |
| | **Maine-et-Loire (49)** | **Irigo** (Angers — Tram, bus), **Choletbus** (Cholet), **Ogalo** (Saumur Val de Loire) | GTFS, GTFS-RT, SIRI |
| | **Vendée (85)** | **Impulsyon** (La Roche-sur-Yon), **Oléane** (Les Sables-d'Olonne), **Hilu** (Saint-Gilles-Croix-de-Vie) | GTFS, GTFS-RT |
| | **Sarthe (72) & Mayenne (53)** | **Setram** (Le Mans — Tram, Tempo, bus), **Réso** (Sablé-sur-Sarthe), **TUL** (Laval), **May'Bus** (Mayenne) | GTFS, GTFS-RT |
| **National & Transmanche** | **Ferroviaire & Maritime** | **SNCF** (TGV Inoui, Ouigo, Intercités, tous TER), **Brittany Ferries** (Saint-Malo, Roscoff, Caen, Cherbourg) | GTFS, GTFS-RT, SIRI SX |
| **Vélos (VLS)** | **Libre-Service (GBFS)** | **VéloZef** (Brest), **VéloQub** (Quimper), **STAR le vélo** (Rennes), **VéloBaie** (St-Brieuc), **Vélocéo** (Vannes), **Twisto Vélolib** (Caen), **Lovélo** (Rouen), **LiA Vélos** (Le Havre), **Naolib Bicloo** (Nantes), **VéloCité** (Angers), **Ogalo Cyclette** (Saumur), **Vél'Nature** (Le Mans), **VélYcéo** (St-Nazaire) + **Pony / Tier / Dott** | GBFS temps réel |

---

## ✨ Fonctionnalités clés d'WestGo

### ✈️ Mode Hors-Ligne & Mode Avion
- **Consultation et calcul d'itinéraire sans réseau :** Téléchargement léger par département ou réseau dans le cache local (`IndexedDB` + Service Worker) pour consulter les fiches horaires et calculer un itinéraire même en **mode avion**, en zone blanche (Monts d'Arrée, campagne) ou en mer vers les îles Anglo-Normandes.
- **Bascule transparente :** Indication claire lorsque les horaires affichés sont théoriques en l'absence de connexion, avec reprise automatique du temps réel dès le retour du réseau.

### 🧭 GPS Turn-by-Turn & Guidage Terrain Multilingue
- **Navigation GPS rue par rue (Piéton & Vélo) :** Guidage étape par étape propulsé par des moteurs de routage open source (OpenRouteService / Valhalla / OSRM), avec synthèse vocale (`TTS`) qui baisse automatiquement le volume de la musique pendant les instructions.
- **Guidage dans les langues régionales :** Choix de la langue d'affichage et des instructions GPS entre le **Français**, le **Breton** (*« Troit a-zehoù »* / *« Troit a-gleiz »*), le **Gallo**, le **Normand** (*« Touornez à draite »* / *« Touornez à gauche »*), le **Jèrriais** et le **Guernésiais** (avec sous-titrage français optionnel).
- **Carte vectorielle fluide (0 €) :** Propulsée par **MapLibre GL JS** et **OpenFreeMap** (sans clé API).
- **Lisibilité Tram & Bus :** Terminus doublés d'un repère géographique clair, affichage des prochains arrêts clés, masquage automatique des lignes inactives le jour même et distinction stricte entre **temps réel GPS** et **horaire théorique**.
- **Boussole hors-ligne :** Flèche radar directionnelle et distance en mètres vers le quai ou l'abribus exact, fonctionnelle sans internet via les capteurs du téléphone.
- **Mode Pluie (Manuel & Automatique) :** Interface à gros boutons contrastés pour une utilisation à une main sous un parapluie, et calcul d'itinéraire favorisant les arrêts équipés d'abribus.

### 🚲 Vélos en Libre-Service (GBFS) & Voies Douces
- **Disponibilité garantie :** Nombre de vélos et de places libres en direct avec marge de sécurité (garantie vélo au départ + place libre à l'arrivée) et filtrage selon l'autonomie de batterie pour les villes vallonnées.
- **Calque Voies Cyclables :** Affichage des pistes protégées, voies vertes, véloroutes et arceaux vélos.

### 🧠 Calcul d'Itinéraire Intelligent
- **Recherche par arrêt, adresse ou lieu :** Départ et arrivée par adresse postale (Base Adresse Nationale via la Géoplateforme IGN) ou par lieu : entreprises, supermarchés et commerces, institutions (mairies, hôpitaux, écoles…), monuments et sites touristiques (OpenStreetMap et BD TOPO).
- **Correspondances garanties vs risquées :** Évaluation en temps réel du battement entre deux véhicules (badges Vert / Orange / Rouge) et protection contre les correspondances risquées sur les derniers départs.
- **Correspondances inattendues mais efficaces :** Détection des jonctions piétonnes rapides entre arrêts proches et des « sauts de puce » en vélo en libre-service pour éviter les détours par le centre-ville.
- **Surveillance des trajets de la veille :** Sauvegarde d'un trajet prévu pour le lendemain avec vérification automatique avant le départ et proposition d'un **Plan B** en cas de retard matinal.

### 🚆 Matériel Roulant & Écologie
- **Identification des véhicules (façon SNCF Connect) :** Croisement des numéros de parc temps réel avec une base locale (`fleet.json`) pour afficher le modèle exact (*Alstom Citadis 302*, *Mercedes Citaro G*, *Bus électrique*, *TER Regio 2N*), les équipements (clim, USB, espace poussette/PMR).
- **Calculateur CO₂ (ADEME) :** Estimation de l'empreinte carbone par trajet ajustée selon la motorisation réelle du véhicule et bilan cumulé des économies réalisées.

### ⚠️ Info Trafic, Météo & Frontières Régionales
- **Bandeau dynamique « Attention aux retards » :** Filtré uniquement sur les lignes et favoris de l'utilisateur, avec tracé des déviations sur la carte.
- **Alertes Vigilance Météo-France :** Croisement des vigilances départementales (Vent violent, Pluie-Inondation, Vagues-Submersion) avec les risques sur le téléphérique de Brest, les cars et les ferries.
- **Accueil multilingue aux frontières :** Notifications automatiques (même hors-ligne) lors d'un changement de département, de région ou de pays en **Breton**, **Gallo**, **Normand**, **Jèrriais** et **Guernésiais** *(avec passage automatique à l'heure britannique -1h, devise £ et clin d'œil historique « Eh oui, la Normandie continue là-bas ! » à l'arrivée dans les îles Anglo-Normandes)*.

### 📱 Écosystème Android, Vie Privée & Social
- **Carnet d'adresses & Historique prédictif :** Stockage 100 % local (`IndexedDB`) avec raccourcis *Maison / Travail / Gare*, mise en cache hors-ligne automatique et export/import JSON.
- **Contrôle Audio Universel (`MediaSession`) :** Mini-contrôleur intégré à la carte compatible avec **Spotify**, **BitChord**, **YouTube Music**, **Deezer**, **Tidal**, **Apple Music** et **Napster**, avec baisse automatique du volume à l'approche de l'arrêt de descente et raccourcis vers des playlists adaptées à la durée du trajet.
- **Android Auto :** Carte et guidage sur l'écran de la voiture : consignes voiture flèche par flèche avec l'heure d'arrivée, zones de contrôle et incidents de trafic signalés à l'approche, ou prochain arrêt et descente pour un trajet en transports. WestGo n'étant pas sur le Play Store, il faut activer « Sources inconnues » dans les paramètres développeur d'Android Auto (voir `DEVELOPPEMENT.md`).
- **Discord Rich Presence (RPC) :**
  - *Mode Complet :* `WestGo • Est dans un Alstom Citadis 302 • Tram A → Porte de Gouesnou`
  - *Mode Discret :* `WestGo • Navigue sur le réseau Bibus` (bascule automatique près du domicile).

---

## 🏗️ Architecture 100 % Gratuite (0 €)

| Composant | Technologie utilisée | Coût |
| :--- | :--- | :--- |
| **Hébergement Web / PWA** | GitHub Pages (`/docs`) | **0 €** |
| **Traitement nocturne GTFS** | GitHub Actions + Python | **0 €** |
| **Cartographie & Tuiles** | MapLibre GL JS + OpenFreeMap | **0 €** |
| **Base de données & Hors-ligne** | IndexedDB + Service Worker (100 % local) | **0 €** |
| **Application Android** | Capacitor / Kotlin + APK sur GitHub Releases | **0 €** |

---

## 🔒 Confidentialité & Cadre Légal

- **Zéro collecte de données :** Aucun serveur central ni compte utilisateur. Vos favoris, trajets et positions GPS restent exclusivement sur votre appareil.
- **Indépendance :** Projet indépendant et bénévole, non affilié officiellement aux opérateurs et autorités organisatrices cités.
