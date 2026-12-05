use laravel::testing::prelude::*;

// The load balancer's health check and the deploy's circuit breaker depend on this route.
#[laravel::test]
async fn the_health_route_is_up(app: Application) {
    app.get("/up").await.assert_ok();
}
