# Tabellone Voli

App web installabile (PWA) per seguire i voli: tabelloni partenze/arrivi con gate per ogni aeroporto,
dettaglio del volo con tracking in tempo reale su mappa, l'aereo "in arrivo" che farà il volo
(tratta precedente dello stesso aeromobile) con il suo tracking, e preferiti per aeroporti, tratte e voli.

## Funzioni
- **Tabellone** per aeroporto (codice IATA): partenze e arrivi da 2 ore fa a 10 ore avanti, orario previsto/stimato,
  terminal, gate, nastro bagagli, stato, filtro per città/volo/compagnia, aggiornamento automatico.
- **Volo**: orari, gate, terminal, check-in, nastro, aeromobile (marche, modello, ICAO24), avanzamento,
  mappa con rotta e posizione live.
- **Da dove arriva l'aereo**: la tratta precedente dello stesso aeromobile, il suo stato, il tempo di rotazione
  (con avviso se è stretto) e la posizione live dell'aereo mentre vola verso il tuo aeroporto. Se la compagnia non ha
  ancora indicato le marche, l'app ricostruisce la giornata della compagnia nell'aeroporto (giri veloci, aerei fermi,
  aerei rimasti a terra la notte, verificati con la rete ADS-B) e mostra la stima come "probabile" (js/rotation.js).
- **Tab** in cima: ogni aeroporto, volo, tratta o aereo aperto resta in un tab (salvati nel browser) con stato e orario del volo;
  su computer si clicca il tab, su telefono si scorre col dito a destra/sinistra sul contenuto o sulla barra dei tab.
- **Fonti** in fondo a ogni pagina: da dove arriva ogni dato (tabellone ufficiale dell'aeroporto, AeroDataBox, ADS-B, calcoli dell'app).
- **Notifiche** (🔔 sul volo): atterraggio e decollo dell'aereo in arrivo, gate e cambi gate, imbarco, ritardi, decollo,
  atterraggio, nastro bagagli, cancellazione. Le manda il Worker, anche ad app chiusa (su iPhone/iPad dall'app aggiunta alla schermata Home).
- **Puntualità** del volo negli ultimi 90 giorni (dalla v4.32): quota di voli entro 15 minuti, ritardo tipico, cancellazioni ed
  elenco dei singoli giorni, dai tabelloni ufficiali copiati dal Worker (worker/history.js, js/punct.js). Nessuna unità AeroDataBox.
- **Preferiti** (☆): aeroporti, tratte (con vista dedicata e tratta inversa) e voli; esportabili/importabili in JSON.
- **Modalità demo** con voli simulati e coerenti, per provarla senza chiave API.

## Fonti dati
| Uso | Fonte | Costo |
|---|---|---|
| Tabelloni, voli per numero, voli per aeromobile | [AeroDataBox](https://rapidapi.com/aedbx-aedbx/api/aerodatabox) via RapidAPI | piano gratuito limitato, piani base a pochi €/mese |
| Posizione live | AeroDataBox, poi [adsb.lol](https://api.adsb.lol) e [OpenSky Network](https://opensky-network.org) | gratis, senza chiave |

La chiave RapidAPI si inserisce in **Impostazioni** e resta salvata solo nel browser.

### Avviso "possibile rimborso" (v4.31, 2026-12-25)
Riquadro verde nella pagina del volo e scritta "possibile rimborso" nel tabellone, calcolati dall'app (`js/compensation.js`)
senza nuove chiamate di rete e senza unità AeroDataBox. È un'indicazione: la causa del ritardo non è nota.
- Ritardo all'arrivo di almeno 3 ore: 250 / 400 / 600 € per distanza (UE, Islanda, Norvegia, Svizzera), 220 / 350 / 520 £
  per il Regno Unito; importo massimo dimezzabile sotto le 4 ore. Tra 2 h 45 e 3 ore, a volo arrivato: caso "al limite".
- Da fuori verso l'UE vale solo per compagnie UE: se la compagnia non è negli elenchi il riquadro lo dice e il tabellone tace.
- Cancellati e dirottati: avviso con le condizioni (preavviso di 14 giorni, arrivo con almeno 3 ore di ritardo).
- Regolamento (UE) 2026/2202: si applica dal 23/10/2027 (ritardo oltre le 3 ore, richiesta entro 9 mesi), già previsto nel codice.
- Test: `node tools/test-compensation.mjs`.

### L'app funziona anche col tetto AeroDataBox raggiunto (v4.30, 2026-12-07)
Problema: col tetto giornaliero raggiunto la pagina di un volo mostrava solo il riquadro rosso "Tetto giornaliero
AeroDataBox raggiunto (13/6 unità … aggiornamenti automatici)" e nient'altro. Causa: il contatore `bgDepth` è globale,
quindi se mentre apri una pagina gira un aggiornamento automatico (timer, catena, marche ipotizzate) anche la tua
pagina veniva contata come "sfondo" (tetto al 50%) e FlightAware veniva saltato.
- Le pagine aperte da te (volo, tabellone, aereo; anche il tasto ↻) passano `{ fg: true }` a `getFlight`,
  `getBoard`, `getFlightsByReg` → mai "sfondo", FlightAware sempre provato come riserva.
- Volo dai tabelloni ufficiali: trovato anche con altra sigla (codeshare, ICAO→IATA, easyJet U2 = DS = EC:
  `numberAliases` in js/api.js).
- Il tetto non è più un errore: piccolo avviso (`budgetNote`/`failBox` in js/app.js); se nessuna fonte ha il volo,
  la pagina propone il tabellone di partenza e flightaware.com.
- Tetto per le pagine aperte da te: resta il tetto pieno del Worker (lo sfondo ha il 50%); nessuna modifica al Worker,
  nessun deploy necessario.
- Test: Playwright con Worker finto (ADB 429 budget; con e senza FlightAware).

### Volo precedente aggiornato dai tabelloni ufficiali (v4.29, 2026-12-03)
Il riquadro "Da dove arriva l'aereo" restava fermo allo stato del primo calcolo (es. FR6185 BRI→PSA "Previsto" e senza
orario di partenza mentre era già decollato): il riquadro si ridisegnava solo se cambiava la stima, e la tratta veniva
spesso dal solo tabellone arrivi di Pisa (che non indica né partenza né stato) o da AeroDataBox in cache 3 ore.
Ora la tratta viene completata coi tabelloni ufficiali di entrambi gli aeroporti (`refreshLegOfficial` in js/api.js,
via Worker, nessuna unità AeroDataBox) a ogni ricalcolo e ogni 2 minuti finché non atterra; il riquadro si ridisegna
quando cambiano stato, orari, gate o nastro.

### Risparmio unità AeroDataBox (v4.28, stato 2026-12-01)
Il piano gratuito si esauriva in ~10 giorni. Ora:
- tabellone AeroDataBox al massimo ogni 3 ore negli aeroporti con tabellone ufficiale (prima 30 min), 30 min negli altri (prima 15);
- volo per numero: concluso 12 h, partenza oltre 6 h → 3 h, oltre 2 h → 45 min, poi 20 min (prima sempre 5 min);
- voli di un aereo 60 min (giorni passati 24 h; prima 15 min); notifiche: 1 chiamata ogni 25 min, max 6 per volo (prima 8 min / 30);
- tetto giornaliero nel Worker (20 unità/giorno o calcolato dalla quota RapidAPI), metà per gli aggiornamenti automatici;
  oltre il tetto: tabelloni ufficiali, ultima copia salvata con la sua età, FlightAware solo per le pagine aperte da te;
- tetto locale di 20 unità/giorno se l'app chiama AeroDataBox senza Worker; consumo visibile in Impostazioni.
- Da fare dopo il deploy del Worker: controllare in Impostazioni che il consumo resti sotto il tetto e se RapidAPI comunica le unità rimaste.

## Avvio
Sono file statici, senza build:

```bash
python3 -m http.server 8000   # poi apri http://localhost:8000
```

Si può pubblicare gratis su GitHub Pages (Settings → Pages → branch `main`, cartella root).
Da telefono: apri il sito e usa "Aggiungi a schermata Home" per installarla come app.

## Struttura
- `index.html`, `style.css` – interfaccia
- `js/app.js` – pagine e navigazione (hash router)
- `js/api.js` – AeroDataBox, tracking live, ricerca della tratta precedente
- `js/compensation.js` – possibile rimborso (regole 261/2004 e UK261)
- `js/demo.js` – generatore di voli simulati
- `js/store.js` – preferiti e impostazioni (localStorage)
- `js/tabs.js` – tab delle pagine aperte e scorrimento col dito
- `js/airports.js` – elenco aeroporti per ricerca e mappa
- `sw.js`, `manifest.webmanifest` – installazione PWA e uso offline dell'interfaccia
- `vendor/` – Leaflet 1.9.4 (mappe)
