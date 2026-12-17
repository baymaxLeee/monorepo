package httpapi

const timeLayout = "2006-01-02T15:04:05.999999Z"

func pointer[T any](value T) *T { return &value }
