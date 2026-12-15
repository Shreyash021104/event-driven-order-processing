-- Each service gets its own database — real service-boundary isolation, not
-- a shared schema. Services create their own tables on boot.
CREATE DATABASE orders_svc;
CREATE DATABASE inventory_svc;
CREATE DATABASE payment_svc;
CREATE DATABASE shipping_svc;
CREATE DATABASE notification_svc;
CREATE DATABASE tracking_svc;
