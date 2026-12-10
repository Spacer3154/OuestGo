# Pont JNI vers le Discord Social SDK (statut Discord). Compilé seulement si le SDK est présent
# dans android/app/discord/sdk (déchiffré par le workflow à partir de sdk.tar.xz.enc).
cmake_minimum_required(VERSION 3.22.1)
project(westgo_discord C)

add_library(discord_partner_sdk SHARED IMPORTED)
set_target_properties(discord_partner_sdk PROPERTIES
    IMPORTED_LOCATION ${DISCORD_SDK}/jni/${ANDROID_ABI}/libdiscord_partner_sdk.so)

add_library(westgo_discord SHARED westgo_discord.c)
target_include_directories(westgo_discord PRIVATE ${DISCORD_SDK}/include)
target_link_libraries(westgo_discord discord_partner_sdk log)
