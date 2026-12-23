-- The names of the people at least this old, in order. A negative age is refused.
IF $min < 0 { THROW "negative age" };
LET $floor = <int> $min;
SELECT VALUE name FROM person WHERE age >= $floor ORDER BY name;
