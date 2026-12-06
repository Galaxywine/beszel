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
			&core.TextField{Id: "systems_geo_country", Name: "geo_country", Max: 2},
			&core.TextField{Id: "systems_loc_country", Name: "loc_country", Max: 2},
			&core.TextField{Id: "systems_loc_city", Name: "loc_city", Max: 64},
			&core.NumberField{Id: "systems_loc_lat", Name: "loc_lat"},
			&core.NumberField{Id: "systems_loc_lon", Name: "loc_lon"},
		)
		return app.Save(collection)
	}, func(app core.App) error {
		collection, err := app.FindCollectionByNameOrId("systems")
		if err != nil {
			return err
		}
		for _, name := range []string{"geo_country", "loc_country", "loc_city", "loc_lat", "loc_lon"} {
			collection.Fields.RemoveByName(name)
		}
		return app.Save(collection)
	})
}
