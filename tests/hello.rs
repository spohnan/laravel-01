use laravel::testing::prelude::*;

#[laravel::test]
async fn the_hello_route_says_hello(app: Application) {
    app.get("/hello").await.assert_ok().assert_see("Hello, world!");
}
