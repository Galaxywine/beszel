package migrations

import (
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	m "ganigeorgiev.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		collection, err := app.FindCollectionByNameOrId("systems")
		if err != nil {
			return err
		}
		collection.Fields.Add(
			&core.TextField{Id: "systems_geo_city", Name: "geo_city", Max: 64},
			&core.NumberField{Id: "systems_geo_lat", Name: "geo_lat"},
			&core.NumberField{Id: "systems_geo_lon", Name: "geo_lon"},
		)
		return app.Save(collection)
	}, func(app core.App) error {
		collection, err := app.FindCollectionByNameOrId("systems")
		if err != nil {
			return err
		}
		for _, name := range []string{"geo_city", "geo_lat", "geo_lon"} {
			collection.Fields.RemoveByName(name)
		}
		return app.Save(collection)
	})
}
