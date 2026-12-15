# HaulProof – working rules

- **Drivers go under their carrier, never a broker's own list.** Callahan (a broker) has no drivers of its own: every
  driver is added under the carrier they drive for (`POST /api/drivers/for-carrier/:carrierId`, the load screen's
  "Add a driver for them", the connector's `carrier=`). The server refuses `POST /api/drivers` and `/import` for a
  broker (`BROKER_OWN_DRIVER`); only the master admin can override with `ownDriver: true`. A driver on the broker's
  own list never sees the carrier's loads and his link opens to "No loads assigned" (Raul, RTW Logistics, 12/15/26).
- Run `npm test` before every commit.
