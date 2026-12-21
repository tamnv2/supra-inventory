# PDA manual asset CI source routing

This PR only enables exact source isolation review for #1056 and the separate CI routing candidate. Existing legacy scopes remain restricted. The native Agent version is verified against the unchanged 0.197.0.0 base. Existing regression tests continue; historical release gates must refuse candidate grants. No runtime edit or release rights. The generic Worker release gate remains unchanged and requires an explicit Owner confirmation for the exact merged runtime SHA. No D172, EXE, APK, OTA, signing or V2 work is included.
