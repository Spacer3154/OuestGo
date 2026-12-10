# Discord Social SDK (statut Discord)

Le statut Discord de WestGo utilise le [Discord Social SDK](https://docs.discord.com/developers/discord-social-sdk/overview)
officiel : l'app transmet le trajet en cours à l'application Discord installée sur le téléphone,
sans token ni connexion au compte.

Le SDK est sous licence Discord et n'est pas redistribué en clair : `sdk.tar.xz.enc` est une archive chiffrée
(AES-256-CBC, PBKDF2 200 000 itérations) contenant, pour arm64-v8a et armeabi-v7a, les `.so`, les `.jar`
et les en-têtes du fichier `discord_partner_sdk.aar` téléchargé depuis le portail développeur.

- **CI** : le workflow *APK Android* la déchiffre avec le secret `DISCORD_SDK_KEY`. Sans ce secret,
  l'APK est construite sans le statut Discord (le reste de l'app est identique).
- **En local** :
  ```bash
  cd android/app/discord
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in sdk.tar.xz.enc -pass env:DISCORD_SDK_KEY | tar -xJ
  ```
- **Mettre à jour le SDK** : télécharger le nouvel `.aar`, refaire l'archive `sdk/` (`libs/*.jar`,
  `jni/{arm64-v8a,armeabi-v7a}/libdiscord_partner_sdk.so`, `include/*.h` depuis `prefab/modules/discord_partner_sdk/include`),
  puis `tar -cJf sdk.tar.xz sdk && openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in sdk.tar.xz -out sdk.tar.xz.enc -pass env:DISCORD_SDK_KEY`.

Application Discord : identifiant `1580473918228275323` (dans `DiscordPresencePlugin.java`).
