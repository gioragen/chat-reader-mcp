# Reading exported chats

This is the default on Windows and Linux. On a Mac, set `"source": "exports"` in the settings and run setup again. Then it only reads ZIP files that WhatsApp's own **Export chat** button makes. From an iPhone to a Mac:

1. On the iPhone, open the chat and tap its name.
2. **Export chat**, then **Without media**.
3. **Save to Files**, then `iCloud Drive/WhatsApp Exports`.

On other systems, put the ZIP files in the `WhatsApp Exports` folder in your home folder, or set `inbox` to another one.

New files are picked up the next time an agent asks, or as they arrive with `watch install` (macOS). Exporting a chat again updates it without duplicates. Exports do not record what you have read, and a reply sent after exporting does not show. Chats with **Restricted chat** turned on cannot be exported.
