# SYN 2IR Music Library

SYN 2IR does not bundle music files in the APK.

At runtime, the launcher creates this user-managed folder on shared storage:

`Music/SYN 2IR/`

Users can copy supported audio files into that folder with their preferred file manager. The launcher Settings page scans the folder and lets the user select a track for looping playback.

Supported extensions currently scanned by the launcher:
- MP3
- M4A
- AAC
- OGG
- WAV
- FLAC

Playback is foreground-only: it pauses when the launcher activity leaves the foreground (including when Minecraft is launched) and resumes when the launcher returns. The user can stop playback from the music library dialog.

No audio track is required or included in the repository or APK.
